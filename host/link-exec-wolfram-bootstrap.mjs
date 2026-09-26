function wolframString(value) {
  return JSON.stringify(String(value));
}

export function renderHostLinkWolframExecBootstrap({ url, profile, reconnectMs = 1000, pollLanes = 4 } = {}) {
  const targetUrl = String(url || "");
  const targetProfile = String(profile || "").trim().toLowerCase();
  if (!targetUrl) throw new Error("Wolfram execution bootstrap requires an HTTP URL");
  if (!/^[a-z][a-z0-9-]*$/.test(targetProfile)) {
    throw new Error("Wolfram execution bootstrap profile must be lowercase letters, digits, and hyphens");
  }
  const retrySeconds = Math.max(0.25, (Number(reconnectMs) || 1000) / 1000);
  const laneCount = Math.max(1, Math.min(16, Math.floor(Number(pollLanes) || 4)));
  return `Global\`$HostLink = Module[
  {url = ${wolframString(targetUrl)}, profile = ${wolframString(targetProfile)}, retry = ${retrySeconds},
   laneCount = ${laneCount}, context = $Context, contextPath = $ContextPath,
   session = None, active = True, registering = False,
   registerTask = None, registerRetryTask = None,
   tasks = ConstantArray[None, ${laneCount}], retryTasks = ConstantArray[None, ${laneCount}],
   submit, register, startLanes, onRegisterBody, onRegisterFail,
   onLaneBody, onLaneFail, scheduleRegisterRetry, scheduleLaneRetry,
   resetSession, removeTask, evaluate, wire, close},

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

  removeTask[item_] := Quiet[If[Head[item] === TaskObject, TaskRemove[item]]];

  scheduleRegisterRetry[] := If[active,
    removeTask[registerRetryTask];
    registerRetryTask = RunScheduledTask[register[], {retry}]
  ];

  scheduleLaneRetry[lane_Integer] := If[active && StringQ[session],
    removeTask[retryTasks[[lane]]];
    retryTasks[[lane]] = RunScheduledTask[submit[None, lane], {retry}]
  ];

  resetSession[] := If[active,
    session = None;
    registering = False;
    removeTask[registerTask];
    Scan[removeTask, tasks];
    Scan[removeTask, retryTasks];
    tasks = ConstantArray[None, laneCount];
    retryTasks = ConstantArray[None, laneCount];
    scheduleRegisterRetry[]
  ];

  onRegisterFail[_] := (registering = False; scheduleRegisterRetry[]);

  onRegisterBody[assoc_] := Module[{response, statusCode, nextSession},
    registering = False;
    response = Quiet @ Check[ImportString[Lookup[assoc, "Body", ""], "RawJSON"], $Failed];
    statusCode = Lookup[assoc, "StatusCode", 200];
    If[!AssociationQ[response] || TrueQ[statusCode >= 400] || KeyExistsQ[response, "error"],
      scheduleRegisterRetry[];
      Return[Null]
    ];
    nextSession = Lookup[response, "sessionId", None];
    If[!StringQ[nextSession], scheduleRegisterRetry[]; Return[Null]];
    session = nextSession;
    startLanes[];
    Null
  ];

  register[] := Module[{body, request},
    If[!active || registering || StringQ[session], Return[Null]];
    registering = True;
    body = <|"profile" -> profile, "language" -> "wolfram"|>;
    request = HTTPRequest[url, <|
      "Method" -> "POST",
      "Headers" -> {"Content-Type" -> "application/json"},
      "Body" -> ExportString[body, "RawJSON"]
    |>];
    registerTask = URLSubmit[
      request,
      HandlerFunctions -> <|"BodyReceived" -> onRegisterBody, "ConnectionFailed" -> onRegisterFail|>,
      HandlerFunctionsKeys -> {"Body", "StatusCode", "TaskStatus", "EventName"},
      TimeConstraint -> 35
    ];
    Null
  ];

  onLaneFail[lane_Integer, expectedSession_String, _] := If[
    active && session === expectedSession,
    scheduleLaneRetry[lane]
  ];

  onLaneBody[lane_Integer, expectedSession_String, assoc_] := Module[
    {response, command, result = None, statusCode},
    If[!active || session =!= expectedSession, Return[Null]];
    response = Quiet @ Check[ImportString[Lookup[assoc, "Body", ""], "RawJSON"], $Failed];
    If[!AssociationQ[response], scheduleLaneRetry[lane]; Return[Null]];
    statusCode = Lookup[assoc, "StatusCode", 200];
    If[TrueQ[statusCode >= 400] || KeyExistsQ[response, "error"],
      resetSession[];
      Return[Null]
    ];
    command = Lookup[response, "command", None];
    If[AssociationQ[command] && Lookup[command, "type", ""] === "execute",
      result = evaluate[ToString[Lookup[command, "source", ""]]];
      result = Append[result, "id" -> Lookup[command, "id", Null]];
    ];
    If[active && session === expectedSession, submit[result, lane]];
    Null
  ];

  submit[result_, lane_Integer] := Module[{body, request, expectedSession, bodyHandler, failHandler},
    If[!active || !StringQ[session] || lane < 1 || lane > laneCount, Return[Null]];
    expectedSession = session;
    body = <|"sessionId" -> expectedSession|>;
    If[AssociationQ[result], body = Append[body, "result" -> result]];
    request = HTTPRequest[url, <|
      "Method" -> "POST",
      "Headers" -> {"Content-Type" -> "application/json"},
      "Body" -> ExportString[body, "RawJSON"]
    |>];
    bodyHandler = With[{laneValue = lane, sessionValue = expectedSession},
      Function[assoc, onLaneBody[laneValue, sessionValue, assoc]]
    ];
    failHandler = With[{laneValue = lane, sessionValue = expectedSession},
      Function[assoc, onLaneFail[laneValue, sessionValue, assoc]]
    ];
    tasks[[lane]] = URLSubmit[
      request,
      HandlerFunctions -> <|"BodyReceived" -> bodyHandler, "ConnectionFailed" -> failHandler|>,
      HandlerFunctionsKeys -> {"Body", "StatusCode", "TaskStatus", "EventName"},
      TimeConstraint -> 35
    ];
    Null
  ];

  startLanes[] := If[active && StringQ[session],
    Do[submit[None, lane], {lane, 1, laneCount}]
  ];

  close[] := (
    active = False;
    removeTask[registerTask];
    removeTask[registerRetryTask];
    Scan[removeTask, tasks];
    Scan[removeTask, retryTasks];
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

  register[];
  <|
    "profile" -> profile,
    "language" -> "wolfram",
    "transport" -> "https-long-poll",
    "state" -> Function[<|
      "active" -> active,
      "sessionId" -> session,
      "context" -> context,
      "pollLanes" -> laneCount
    |>],
    "close" -> Function[close[]]
  |>
]`;
}
