function wolframString(value) {
  return JSON.stringify(String(value));
}

export function renderHostLinkWolframExecBootstrap({ url, profile, reconnectMs = 1000 } = {}) {
  const targetUrl = String(url || "");
  const targetProfile = String(profile || "").trim().toLowerCase();
  if (!targetUrl) throw new Error("Wolfram execution bootstrap requires an HTTP URL");
  if (!/^[a-z][a-z0-9-]*$/.test(targetProfile)) {
    throw new Error("Wolfram execution bootstrap profile must be lowercase letters, digits, and hyphens");
  }
  const retrySeconds = Math.max(0.25, (Number(reconnectMs) || 1000) / 1000);
  return `Global\`$HostLink = Module[
  {url = ${wolframString(targetUrl)}, profile = ${wolframString(targetProfile)}, retry = ${retrySeconds},
   context = $Context, contextPath = $ContextPath, session = None, active = True,
   task = None, retryTask = None, submit, onBody, onFail, scheduleRetry, evaluate, wire, close},

  wire[value_] := Which[
    value === Null, Null,
    StringQ[value] || IntegerQ[value] || MatchQ[value, _Real] || value === True || value === False, value,
    AssociationQ[value], Association @ KeyValueMap[((If[StringQ[#1], #1, ToString[#1, InputForm]]) -> wire[#2]) &, value],
    ListQ[value], wire /@ value,
    True, <|"type" -> "wolfram-expression", "inputForm" -> ToString[value, InputForm]|>
  ];

  evaluate[source_String] := Block[
    {$Context = context, $ContextPath = contextPath, $MessageList = {}, $Messages = {}},
    Module[{value, messages, failed},
      value = CheckAbort[Quiet[Check[ToExpression[source, InputForm], $Failed]], $Aborted];
      messages = ToString[#, InputForm] & /@ $MessageList;
      failed = value === $Failed || value === $Aborted;
      If[failed,
        <|
          "type" -> "result", "status" -> 1, "stdout" -> "",
          "stderr" -> If[messages === {}, ToString[value, InputForm] <> "\\n", StringRiffle[messages, "\\n"] <> "\\n"],
          "error" -> <|"name" -> "WolframEvaluationError", "message" -> If[messages === {}, ToString[value, InputForm], StringRiffle[messages, "; "]]|>
        |>,
        <|
          "type" -> "result", "status" -> 0,
          "stdout" -> If[value === Null, "", ToString[value, InputForm] <> "\\n"],
          "stderr" -> If[messages === {}, "", StringRiffle[messages, "\\n"] <> "\\n"],
          "value" -> wire[value]
        |>
      ]
    ]
  ];

  scheduleRetry[] := If[active,
    Quiet[If[Head[retryTask] === TaskObject, TaskRemove[retryTask]]];
    retryTask = RunScheduledTask[submit[None], {retry}]
  ];

  onFail[_] := scheduleRetry[];

  onBody[assoc_] := Module[{response, command, result = None, statusCode},
    response = Quiet @ Check[ImportString[Lookup[assoc, "Body", ""], "RawJSON"], $Failed];
    If[!AssociationQ[response], scheduleRetry[]; Return[Null]];
    statusCode = Lookup[assoc, "StatusCode", 200];
    If[TrueQ[statusCode >= 400] || KeyExistsQ[response, "error"],
      session = None;
      scheduleRetry[];
      Return[Null]
    ];
    session = Lookup[response, "sessionId", session];
    command = Lookup[response, "command", None];
    If[AssociationQ[command] && Lookup[command, "type", ""] === "execute",
      result = evaluate[ToString[Lookup[command, "source", ""]]];
      result = Append[result, "id" -> Lookup[command, "id", Null]];
    ];
    If[active, submit[result]];
    Null
  ];

  submit[result_] := Module[{body, request},
    If[!active, Return[Null]];
    body = <|"profile" -> profile, "language" -> "wolfram"|>;
    If[StringQ[session], body = Append[body, "sessionId" -> session]];
    If[AssociationQ[result], body = Append[body, "result" -> result]];
    request = HTTPRequest[url, <|
      "Method" -> "POST",
      "Headers" -> {"Content-Type" -> "application/json"},
      "Body" -> ExportString[body, "RawJSON"]
    |>];
    task = URLSubmit[
      request,
      HandlerFunctions -> <|"BodyReceived" -> onBody, "ConnectionFailed" -> onFail|>,
      HandlerFunctionsKeys -> {"Body", "StatusCode", "TaskStatus", "EventName"},
      TimeConstraint -> 35
    ];
    Null
  ];

  close[] := (
    active = False;
    Quiet[If[Head[task] === TaskObject, TaskRemove[task]]];
    Quiet[If[Head[retryTask] === TaskObject, TaskRemove[retryTask]]];
    If[StringQ[session],
      Quiet @ Check[
        URLRead[
          HTTPRequest[url, <|
            "Method" -> "POST",
            "Headers" -> {"Content-Type" -> "application/json"},
            "Body" -> ExportString[<|"sessionId" -> session, "close" -> True|>, "RawJSON"]
          |>],
          TimeConstraint -> 2
        ],
        Null
      ]
    ];
    Null
  );

  submit[None];
  <|
    "profile" -> profile,
    "language" -> "wolfram",
    "transport" -> "https-long-poll",
    "state" -> Function[<|"active" -> active, "sessionId" -> session, "context" -> context|>],
    "close" -> Function[close[]]
  |>
]`;
}
