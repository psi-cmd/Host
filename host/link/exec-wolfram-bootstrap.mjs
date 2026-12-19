function wolframString(value) {
  return JSON.stringify(String(value));
}

export function renderHostLinkWolframExecBootstrap({ url, profile, reconnectMs = 1000, pollLanes = 4, askPassword = false, localToken = "" } = {}) {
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
   (* HostLink authentication: a password when the Host requires one (set
      Global\`$HostLinkPassword first to skip the prompt), or a pairing code to
      approve on the Host; the device key it returns lets later registrations
      skip pairing while this kernel lives. *)
   password = ${askPassword ? `If[StringQ[Global\`$HostLinkPassword], Global\`$HostLinkPassword, InputString["HostLink password for profile ${targetProfile}: "]]` : `""`},
   localToken = ${JSON.stringify(String(localToken || ""))},
   deviceKey = None, pairingTicket = None, pairingCode = None,
   registerTask = None, registerRetryTask = None,
   tasks = ConstantArray[None, ${laneCount}], retryTasks = ConstantArray[None, ${laneCount}],
   submit, register, startLanes, onRegisterBody, onRegisterFail,
   onLaneBody, onLaneFail, scheduleRegisterRetry, scheduleLaneRetry,
   resetSession, stop, removeTask, evaluate, respond, wire, close},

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
          "status" -> 1, "stdout" -> "",
          "stderr" -> If[messages === {}, ToString[value, InputForm] <> "\\n", StringRiffle[messages, "\\n"] <> "\\n"],
          "error" -> <|"name" -> "WolframEvaluationError", "message" -> If[messages === {}, ToString[value, InputForm], StringRiffle[messages, "; "]]|>
        |>,
        <|
          "status" -> 0,
          "stdout" -> If[value === Null, "", ToString[value, InputForm] <> "\\n"],
          "stderr" -> If[messages === {}, "", StringRiffle[messages, "\\n"] <> "\\n"],
          "value" -> wire[value]
        |>
      ]
    ]
  ];

  (* One exec.run answer as a HostLink/2 JSON-RPC response. *)
  respond[id_, result_Association] := If[result["status"] === 0,
    <|"jsonrpc" -> "2.0", "id" -> id, "result" -> KeyDrop[result, "status"]|>,
    <|"jsonrpc" -> "2.0", "id" -> id, "error" -> <|
      "code" -> 1,
      "message" -> Lookup[result["error"], "message", "Wolfram evaluation failed"],
      "data" -> <|"stdout" -> result["stdout"], "stderr" -> result["stderr"], "error" -> result["error"]|>
    |>|>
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

  (* Replaced by a newer connection or closed: stop for good. *)
  stop[] := (
    active = False;
    session = None;
    removeTask[registerTask];
    removeTask[registerRetryTask];
    Scan[removeTask, tasks];
    Scan[removeTask, retryTasks];
  );

  onRegisterFail[_] := (registering = False; scheduleRegisterRetry[]);

  onRegisterBody[assoc_] := Module[{response, statusCode, nextSession},
    registering = False;
    response = Quiet @ Check[ImportString[Lookup[assoc, "Body", ""], "RawJSON"], $Failed];
    statusCode = Lookup[assoc, "StatusCode", 200];
    If[TrueQ[statusCode == 401] && AssociationQ[response],
      active = False;
      Print["HostLink refused this profile: ", Lookup[Lookup[response, "error", <||>], "message", "unauthorized"]];
      Return[Null]
    ];
    If[!AssociationQ[response] || TrueQ[statusCode >= 400] || KeyExistsQ[response, "error"],
      scheduleRegisterRetry[];
      Return[Null]
    ];
    If[AssociationQ[Lookup[Lookup[response, "result", <||>], "pairing", None]],
      With[{pairing = response["result"]["pairing"]},
        pairingTicket = pairing["ticket"];
        If[pairingCode =!= pairing["code"],
          pairingCode = pairing["code"];
          Print["HostLink pairing code for ", profile, ": ", pairingCode];
          Print["Approve it on the Host machine within ", Round[Lookup[pairing, "expiresInSec", 600]/60], " minutes: npm run host:approve -- ", pairingCode]
        ]
      ];
      removeTask[registerRetryTask];
      registerRetryTask = RunScheduledTask[register[], {3}];
      Return[Null]
    ];
    nextSession = Lookup[Lookup[response, "result", <||>], "session", None];
    If[!StringQ[nextSession], scheduleRegisterRetry[]; Return[Null]];
    If[StringQ[Lookup[response["result"], "deviceKey", None]], deviceKey = response["result"]["deviceKey"]];
    pairingTicket = None; pairingCode = None;
    session = nextSession;
    startLanes[];
    Null
  ];

  register[] := Module[{body, request},
    If[!active || registering || StringQ[session], Return[Null]];
    registering = True;
    body = <|"jsonrpc" -> "2.0", "id" -> 1, "method" -> "hostlink.hello", "params" -> <|
      "profile" -> profile, "kind" -> "exec", "language" -> "wolfram",
      "client" -> <|"name" -> "exec.wl", "version" -> "3"|>,
      If[password =!= "", <|"password" -> password|>, <||>],
      If[localToken =!= "", <|"localToken" -> localToken|>, <||>],
      If[StringQ[deviceKey], <|"deviceKey" -> deviceKey|>, <||>],
      If[StringQ[pairingTicket], <|"pairingTicket" -> pairingTicket|>, <||>]
    |>|>;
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

  (* 200 carries one request, 204 means nothing to do, 410 means replaced or
     closed (stop), and 404 means the session expired or the server restarted
     (register again). *)
  onLaneBody[lane_Integer, expectedSession_String, assoc_] := Module[
    {request, result = None, statusCode},
    If[!active || session =!= expectedSession, Return[Null]];
    statusCode = Lookup[assoc, "StatusCode", 200];
    Which[
      statusCode === 410, stop[]; Return[Null],
      statusCode === 404, resetSession[]; Return[Null],
      statusCode === 204, Null,
      TrueQ[statusCode >= 400], scheduleLaneRetry[lane]; Return[Null],
      True,
        request = Quiet @ Check[ImportString[Lookup[assoc, "Body", ""], "RawJSON"], $Failed];
        If[!AssociationQ[request], scheduleLaneRetry[lane]; Return[Null]];
        If[Lookup[request, "method", ""] === "exec.run",
          result = respond[
            Lookup[request, "id", Null],
            evaluate[ToString[Lookup[Lookup[request, "params", <||>], "source", ""]]]
          ]
        ]
    ];
    If[active && session === expectedSession, submit[result, lane]];
    Null
  ];

  submit[result_, lane_Integer] := Module[{body, request, expectedSession, bodyHandler, failHandler},
    If[!active || !StringQ[session] || lane < 1 || lane > laneCount, Return[Null]];
    expectedSession = session;
    body = If[AssociationQ[result], ExportString[result, "RawJSON"], ""];
    request = HTTPRequest[url, <|
      "Method" -> "POST",
      "Headers" -> {"Content-Type" -> "application/json", "HostLink-Session" -> expectedSession},
      "Body" -> body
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
            "Method" -> "DELETE",
            "Headers" -> {"HostLink-Session" -> session}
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
