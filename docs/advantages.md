# Why Host?

Host is a shared, programmable execution environment for AI agents. Its design is motivated by the cost of repeatedly crossing boundaries between model inference, tool invocation, application state and reusable automation.

This document explains the architectural advantages of Host, rather than enumerating its features. The comparison is with common direct MCP tool calling, MCP-oriented code mode, and local agent harnesses. These are not mutually exclusive categories: a stateful MCP server or an extensible harness can implement many of the same mechanisms.

## 1. Minimize unnecessary serialization and round trips

A tool call is a useful boundary when the model needs to make a new decision. It is a less useful boundary when one operation merely supplies data to another.

Consider retrieving a collection, analyzing it, and applying the result. With direct tool calling, the intermediate collection may have to be encoded, delivered to the model's context, and reconstructed as arguments to another tool. Even when the model has nothing substantive to decide, it participates in the transfer.

In Host, the same work can be expressed as a program:

```js
const data = await source.get();
const result = await analyzer.process(data);
await target.apply(result);
return result.summary;
```

Here, `source`, `analyzer` and `target` represent application or capability objects already available to the program. Only the summary needs to cross back into the model's context. This is the central benefit of code mode generally, not a capability unique to Host.

Host extends the idea beyond composition within a single execution. A flow's namespace retains live JavaScript objects across applies: a browser page, a repository index, an instrumentation session, or a bound analysis graph can remain accessible without being projected into an identifier and reconstructed on every call.

There is also a boundary at the API design level. An Elevated module can return objects with methods rather than defining a separately serializable request and response for every operation on those objects. This reduces the amount of object lifecycle management and protocol adaptation that an integration must implement.

These mechanisms reduce different costs:

| Boundary | Avoidable cost | Host mechanism |
| --- | --- | --- |
| Model ↔ execution | Intermediate context tokens, tool turns and model-mediated argument reconstruction | Compose operations in an apply |
| Apply ↔ apply | Repeated initialization, connection setup and object reconstruction | Flow namespace and retained handles |
| Capability ↔ caller | Tool schemas and object-ID protocols created solely to cross an interface boundary | Native JavaScript APIs and objects |
| Execution ↔ model | Large, irrelevant result payloads | Local filtering, aggregation, bounded text projection and media observation |

Host does not eliminate serialization altogether. MCP transport, remote processes, Host Link and application bridges still need appropriate wire representations. A JavaScript handle to a remote application object does not mean the remote object resides in the Host heap. The goal is to avoid imposing additional boundaries where the computation and its state can legitimately remain together.

Neither does this guarantee a speedup for every task. A task dominated by an expensive external operation may see little wall-clock improvement. The measurable gains are fewer unnecessary model turns, less intermediate data traffic, less initialization and less adapter code.

## 2. Preserve existing programming abstractions

Much of the software an agent might use already has a mature programming interface: Blender has Python and `bpy`, Figma has its Plugin API, browsers have CDP and Playwright, and native instrumentation has Frida.

Turning each of these interfaces into a flat catalog of agent-specific tools creates a second abstraction to design, document and maintain. It may introduce artificial restrictions on composition or require identifiers for objects whose lifecycle was already handled by the original API.

Host provides several ways to reuse those interfaces:

- Use a native JavaScript library or an Elevated facade when the capability belongs naturally in the Host runtime.
- Use a connected execution profile when code belongs inside a shell, Python interpreter, browser realm or other application runtime.
- Use an existing MCP server when its tool interface already provides the appropriate abstraction.

For example, a Blender integration can allow an agent to execute Python inside the active application session rather than exposing individual tools for creating vertices, editing material nodes, setting camera properties and rendering. The original application API retains its expressiveness, and the agent can use its programming knowledge.

This does not mean that all wrappers are undesirable. A high-level operation is worthwhile when it encapsulates meaningful domain semantics, difficult lifecycle constraints, or a stable and frequently repeated workflow. The distinction is between an abstraction that adds value and an abstraction imposed merely because the caller is an agent.

Host Link is particularly useful when the relevant state already exists inside an application. Instead of exporting that state and trying to recreate it elsewhere, Host can send code to the environment in which the state naturally lives.

## 3. Separate deterministic execution from model reasoning

An agent should reason about questions whose answers are not yet known, rather than spend model turns implementing a deterministic scheduler.

JavaScript allows a single apply to express dependent operations, independent parallel work, loops, conditional branches, numerical processing and result selection. For example:

```js
const results = await Promise.allSettled(
  paths.map(path => host.read(path))
);
return results.map((result, index) => ({
  path: paths[index],
  excerpt: result.status === "fulfilled"
    ? result.value.text.seek(/error|warning/i, { maxChars: 2000 })
    : String(result.reason)
}));
```

The model chooses the files and the relevant evidence. The runtime performs the reads, handles their independent outcomes and prepares bounded excerpts. It need not involve the model after each read.

This distinction also motivates Bang Cells and `seek()`. Bang Cells preserve literal source when a program contains another language or a patch. Text projection lets the program return matching evidence with a deliberate character budget rather than an entire log or an unconstrained generated summary. Media observation similarly passes images and audio through their appropriate content channels.

Code mode offers many of the same orchestration benefits. Host broadens the set of things that can be orchestrated together, including retained objects, application runtimes, local system operations and remote execution targets. The objective is not to maximize the amount of code in each apply: it is to put computation between genuine decision points.

## 4. Allow abstractions to emerge from actual work

An integration does not need to begin with a comprehensive tool specification.

An agent can start with an existing application API and write an exploratory program. If a pattern repeats, it can retain a helper or extract a reusable script. When the pattern proves useful across tasks, it can become an Elevated capability with a documented contract. Stable, procedural fragments of workflow guidance may later be implemented as executable routines.

```mermaid
flowchart LR
    A["Exploratory code"] --> B["Reusable helper"]
    B --> C["Elevated API"]
    C --> D["Documented usage / skill"]
    D --> E["Stable executable routines"]
    D -. "New evidence" .-> C
```

This is a possible progression, not a mandatory development pipeline. A simple integration may need only a few functions. An existing library may already have the right abstraction and require no additional facade.

Elevated supports this process by packaging implementation, discovery metadata and documentation together. When authorized to author a capability, an agent can register it during work and make it discoverable to subsequent flows. The runtime also supports additional capability directories, allowing deployments to maintain their own libraries.

One important distinction is between workflow guidance and executable routines. Guidance tells the agent when and why to perform an operation; a routine can encode the ordering and lifecycle of operations once those choices no longer carry task-specific meaning. Prematurely hiding meaningful choices in a routine would reduce rather than improve expressiveness.

The resulting capability ecosystem can evolve in response to repeated practical demands instead of having to anticipate every possible agent task in advance.

### Share a method as a script

Some methods are worth sharing even when they are too specific to justify a dedicated tool. Host exposes basic operations such as reading files, running commands and querying applications as JavaScript functions and methods. A short script can therefore preserve how an agent broke a problem into parts and combined the results.

Consider the instruction “let the designer adjust the spacing between the parts in Blender.” The [Blender UI helpers](../host-elevated/blender/doc.md#design-controls) give an agent a way to express that request as a single slider. The agent writes two small Python functions, `get_spacing()` to measure the current spacing and `set_spacing(value)` to reposition the parts, then passes both to `controls.slider()`. The designer can now adjust the scene directly in Blender.

The script preserves a design decision that the original instruction leaves open. It gives the designer one meaningful parameter and puts the geometry needed to coordinate several objects in the setter. Another agent can reuse that division of work for a different model by adapting the two functions.

In the [logo design project](examples/blender-logo.md), the agent kept the panel source in `host.ns.controlSource` across applies and saved it as `host_logo_controls.py` alongside the Blender file. A brief note can explain why those controls were useful. The script lets the next person or agent inspect, run and adapt the method without having to turn a project-specific panel into a separate tool.

## 5. Decouple capability infrastructure from the agent harness

A local agent harness manages the model's interaction loop, conversation state, tool selection and user interaction. Host does not need to own that loop.

Instead, a long-lived Host service can provide multiple agents with the same installed capabilities, application connections, execution profiles and operational documentation.

```mermaid
flowchart LR
    A["Cloud agent"] --> H["Shared Host"]
    B["Local coding agent"] --> H
    C["Other harness"] --> H
    H --> E["Elevated + documentation"]
    H --> P["Execution profiles"]
    H --> L["Apply history"]
```

The agent-facing contract begins with `README_FIRST()` and `host_apply()`. The first supplies a flow ID and the operational manual. Detailed subsystem contracts, capability documentation and optional workflow skills are obtained on demand from that same environment.

This distribution model matters because a capability is not only executable code. It also includes the knowledge of how to use it, which failure modes to expect, and when to prefer it over lower-level mechanisms. Installing and updating that knowledge independently in every agent harness creates unnecessary duplication and version drift.

A shared service reduces that administrative burden. It also gives different clients a common substrate for inter-flow mail, task coordination and execution history. Flow namespaces remain separate, even though the underlying machines and capabilities can be shared.

This is a recommended deployment topology, not an assertion that independent Host instances cannot be useful. Separate deployments may be appropriate for different trust domains, operating environments or capability sets.

## 6. Make execution empirically improvable

A capability being available does not establish that an agent will discover it, use it correctly, or use it economically.

Host's centralized apply history records actual execution source, flow identity, timings, outcome information, bounded result previews and observation metadata. README receipts and manual hashes help associate an execution with the guidance available at that time.

This supports a feedback loop:

```mermaid
flowchart LR
    A["Agent execution"] --> B["Apply history"]
    B --> C["Analyze behavior"]
    C --> D["Improve API / documentation / skill"]
    D --> A
```

For example, when examining a binary-analysis workflow, one can ask whether an agent repeatedly rebuilds an analysis graph, writes temporary scripts despite existing graph APIs, performs independent queries sequentially, or repeatedly misses an available capability. These questions motivate different improvements: retaining an object, adding a better primitive, clarifying a documented workflow, or changing the agent's exploration strategy.

Useful measures include apply counts, repeated initialization, error and retry frequency, recorded execution time, and how often an operation sends information back to the model that could have been reduced locally. Such measures are evidence for investigation rather than optimization targets in isolation. Fewer calls are not necessarily better if the agent loses important observations or makes less reliable decisions.

The logs have limitations. The static API index describes source mentions, not proof that a branch executed. Result previews can be truncated. Recorded apply duration does not include all model inference, user interaction or external activity. Actions outside Host are not captured, and logs do not reveal the model's private reasoning.

Host therefore enables empirical optimization, rather than automatically learning from execution. Human or agent reviewers must interpret the evidence, implement improvements and validate subsequent behavior. Sensitive execution source and output also need to be handled appropriately when sharing histories.

## 7. Preserve a shared live environment for humans and agents

Not all tasks benefit from replacing direct human manipulation with natural-language instructions.

For geometry, visual design, audio and other perceptual work, a person may reason most efficiently by interacting with a model, listening to a sound, or adjusting parameters in a live application. Describing each small adjustment to an agent can introduce friction without adding useful intelligence.

Host allows an agent to work in the same environment as the human. It can create a parameterized artifact, construct an interface for the task, observe its output, and continue working from the state produced by human interaction.

The [logo-design example](examples/blender-logo.md) illustrates this in Blender. The agent created a custom control panel exposing geometry, materials and lighting. A person could explore those parameters directly in the application's viewport; the agent could subsequently read the current values and extend or refine the underlying implementation.

The result is not merely an artifact delivered by an agent. It is an artifact together with a space in which human judgment and agent programming can cooperate.

The same principle applies to multiple agents operating on common resources. Shared access does not automatically resolve concurrent modifications or application-specific scheduling constraints; those must still be managed according to the application's semantics and the task.

## What Host does not claim

Host is not a model, a replacement for an agent harness, or a security sandbox. Its runtime operates with the permissions available in the connected execution environments. Shared infrastructure should be used by mutually trusted clients within an appropriate trust domain.

Nor is Host inherently preferable to every other tool architecture. A small stateless operation may be adequately exposed through ordinary MCP. A task that primarily composes existing tools may need only a code-mode gateway. A local coding task may already be well served by a harness with shell and file access. An isolated sandbox may be preferable for untrusted code or reproducible disposable workloads.

Host becomes especially relevant when work repeatedly crosses application and machine boundaries, benefits from live state, requires access to expressive native APIs, or is carried out by several agent clients and humans over time.

The design objective is to make useful computation, reusable abstractions and working state available at the place where they are most naturally maintained, while minimizing the overhead of involving the model in their transport and management.

[Back to Host](../README.md)
