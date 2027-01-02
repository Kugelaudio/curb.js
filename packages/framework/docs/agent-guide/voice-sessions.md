# Voice sessions

Curb runs the voice session itself, and it is the same session on every route:

| Route | Started by |
|---|---|
| Browser voice in the preview | `npm run dev` (`curb dev`) |
| LiveKit worker | `npm start` (`curb start`) |
| Built artifact | `curb build`, then its entrypoint in worker, direct-join or managed mode ([Hosting a Curb agent yourself](./hosting.md#built-artifact-curb-build)) |

The [interactive UI companion](./interactive-ui.md) runs on its own LiveKit data channel alongside audio.

A project holds no voice session code. What the session does is set where the agent is
authored:

| Setting | Where |
|---|---|
| LLM, speech-to-text, text-to-speech | `<Agent llm stt tts>`, overridden by the active `<Skill>` (see [Agents and skills](./agents-and-skills.md)) |
| Who speaks first | `defineAgent({ firstTurn })`: `"user"` (the default), `"agent"`, or `{ say }` for exact words |
| Endpointing and the silence check-in | `defineAgent({ turnTaking })`, or `VOICE_ENDPOINTING_MIN_MS` (300) in `.env`; `VOICE_ENDPOINTING_MAX_MS` (3000), `VOICE_SILENCE_FOLLOWUP_MS` (2500) in `.env` |
| Azure segmentation silence | `azure.stt({ segmentationMs })` |
| Anything else in the LiveKit session | `defineAgent({ pipeline })` ([Override the LiveKit pipeline](./livekit-pipeline.md)) |

A changed prop applies from the next render, mid-call included: the session swaps its
speech providers when the tree renders others. `curb dev` applies a saved `.env` (and saved
code) by reloading the agent once no call is live; `curb start` reads the environment when
it starts.

## Change how a call runs

| To change | Use |
|---|---|
| Who opens the call, and in which words | `defineAgent({ firstTurn })` |
| The order of a conversation | `<Procedure>` with `<Step>`s |
| What needs the caller's yes | `<Tool confirm>` |
| Which skill runs next, from code | `useRouter().push(path)` |
| Steps per turn | `defineAgent({ maxSteps })` |
| History the model reads | `defineAgent({ maxTranscriptMessages })` |
| Skills open at once | `defineAgent({ maxLoadedSkills })` |
| When a turn is over | `defineAgent({ turnTaking: { endOfTurn, pauseMs } })`; for KugelTurn's level, `endOfTurn: kugelaudio.turn({ level })` ([Turn-taking](./voice.md#turn-taking)) |
| The silence check-in | `VOICE_SILENCE_FOLLOWUP_MS` in `.env` |
| A short line while a reply takes long | `<Agent waitingLine>` (off by default, [Waiting lines](#waiting-lines)) |
| Keeping background speech from interrupting | `VOICE_NOISE_GUARD=1` in `.env` (off by default; while it is on, a much quieter caller is heard only when they say a stop word such as "stop" or "Stopp") |

## Waiting lines

A slow model or a slow tool leaves the caller in silence. `<Agent waitingLine>` makes Curb say a
short line of its own meanwhile, such as "One moment, please." It is off by default, and with it
off a call runs as it did before.

```tsx
<Agent waitingLine>...</Agent>
<Agent waitingLine={{ afterMs: 1500, againAfterMs: 4000 }}>...</Agent>
```

The setting is read once, when the call's voice session starts. What the call already brings by then,
such as `useClient()` or `useVariant()` on a hosted call, can switch it for that call; a change
later in the call does nothing.

**When.** The first line starts `afterMs` after the caller's last word, if the reply has not begun
to arrive by then. While the wait goes on, a further line starts `againAfterMs` after the one before
ended, until the answer or the error reaches the caller. The same clock runs after part of a reply,
such as the words a model says before it calls a slow tool. A quick reply gets no line: once the
reply's text arrives, Curb waits up to three seconds for its audio, and no longer than five seconds
of silence unless `afterMs` or `againAfterMs` asks for more.

**What it says.** Fixed lines, made with the call's voice and without a model request, in the
language of `tts` (else of `stt`, else English): English, German, French, Italian, Spanish,
Portuguese, Dutch, Polish and Romanian. A call in another language gets no line. A turn opens with
a line such as "One moment, please."; later ones say the work goes on, and the third says that it
takes longer than it should and there is no answer yet. No line says that anything worked or
failed, and the same one is never said twice in a row.

**What it does not change.** A line is not a reply. It calls no tool, and it is in neither the
transcript the model reads nor the recorded turns: the record has it as
[`curb.voice_waiting_line`](./host-protocol.md#event-stream) and `curb.voice_waiting_ended`, so
the first line and the first audio of the answer are timed apart. Latency figures, read-back
confirmation, `skip_turn`, `end_call` and the silence check-in go on as without it.

**A long wait.** The lines go on until the answer arrives or the model request times out, and then
the caller hears the fallback line. The limit is `AGENT_LLM_TIMEOUT_MS`, 60 seconds by default
([Configuration](./configuration.md)): consider a shorter one for an agent that uses `waitingLine`.
It limits each model request, not a tool that is running, so give a tool that can hang a time limit
of its own.

**Interrupting.** The caller's voice stops a line once it has gone on long enough to stop a reply,
or when speech-to-text has words for it. A cough or a short noise does not. A tool that is running
keeps running. A line that is playing when the answer is ready is heard to its end, and the answer
follows it after a short pause. In `curb dev` and on relay calls, a line said between two parts of one reply is stopped
only together with that reply.

**When there is none.**

- The model calls `skip_turn` or `end_call`, for example for a caller who asked for a moment.
- The turn was typed, or started by the framework, not by the caller speaking.
- A transfer is being announced or ringing, or the target has the call.
- A speech-to-speech call (`s2s`).

A model that takes longer than `afterMs` to call `skip_turn` can let a line start first; the call
to `skip_turn` then stops it. Raise `afterMs` for a slow model that skips often.

## How a call opens

As soon as the caller is in the room, before any turn runs, the conversation's info carries:

| Key | Value |
|---|---|
| `caller.identity` | the caller's LiveKit participant identity |
| `call.channel` | `"phone"` when the call is on a phone line, also when the caller's number is withheld or unknown; absent otherwise |
| `caller.phoneNumber` | the number of the person on the phone: the caller on an inbound call, the person dialed on an outbound one. Absent when the number is withheld or unknown, and on calls that are not on a phone line |
| `caller.phoneNumberWithheld` | a boolean: `true` when the caller withheld their number, `false` when the number's source says it is not; absent when the route has no number source (below) |
| `call.agentNumber` | the agent's own number on this call (the number called on an inbound call, the number calling on an outbound one), so an agent with several numbers knows which line rang; absent when unknown |
| `call.carrierVerified` | a boolean: whether the carrier verified the caller's number, as the host sent it. Inbound calls only (on an outbound call `fromE164` is the agent's own number); absent when the host did not say |

A SIP participant makes the call a phone call (`call.channel: "phone"`) on every route, also when
no number is known. The number keys (`caller.phoneNumber`, `caller.phoneNumberWithheld`,
`call.agentNumber`, `call.carrierVerified`) have exactly one source per route:

| Route | The number's one source |
|---|---|
| Managed runner (`POST /v1/sessions`, over a LiveKit room or a media relay) | the start request's `call` block ([host protocol](./host-protocol.md#routes)), set before the session starts. Without `call`, the call has no number |
| Direct join (`CURB_REALTIME_URL` + `CURB_REALTIME_TOKEN`) | none: its environment carries no `call` block, so the call has no number |
| `curb dev` | none: a preview call comes from the browser, not a phone line |
| LiveKit worker (`curb start`, a built artifact in worker mode) | the room's SIP participant, since no host sends this route a `call` block |

On those routes the room's SIP attributes are never read for the number, also when they hold a
real one: a host may keep the number out of the room and put a placeholder there.

On the LiveKit worker route the SIP participant's `sip.phoneNumber` attribute becomes
`caller.phoneNumber` only when it is a phone number: an optional leading `+`, then 3 to 15
digits, with spaces, dots, dashes or parentheses between them, taken as sent (E.164 such as
`+4989555000`, the same without the `+`, or a national format such as `089 555000`). Anything
with a letter in it, such as a placeholder identity, is never taken for a number. `anonymous`,
`restricted`, `private` or `withheld` there sets `caller.phoneNumberWithheld: true`; otherwise it
is `false`. Its `sip.trunkPhoneNumber`, under the same rule, becomes `call.agentNumber`.

Test whether a call is on the phone with `call.channel`, never with `caller.phoneNumber`: a
caller who withheld their number is on the phone and can still be transferred. Offer to call
someone back "on the number you are calling from" only when `caller.phoneNumber` is set;
`<Handoff>` does this for you.

A call LiveKit dispatched to a worker (`curb start`, a built artifact in worker mode)
also carries its job, set before the session starts:

| Key | Value |
|---|---|
| `call.roomName` | the LiveKit room |
| `call.jobId` | LiveKit's job id |
| `call.metadata` | the dispatch's metadata, as sent (an explicit dispatch's per-call data); absent when empty |

A call a host placed with a `clientContext` (a hosted platform's web widget or session API,
or your own host, see [Hosting a Curb agent yourself](./hosting.md)) also carries what the caller's page said about the
call, set before the session starts:

| Key | Value |
|---|---|
| `client.<key>` | the start request's `clientContext.<key>`, always a string; absent when the page sent none |

Every hosted or dispatched call also carries `call.direction`: `outbound` when the host dialed the caller (the start request's `direction`), else `inbound`; a LiveKit dispatch always reads `inbound`.

A call a host placed with `experiments` (a hosted platform assigns them from the agent's
`defineAgent({ experiments })`) also carries the variant it got in each, set before the
session starts. Unlike `client.*`, the host assigned it, so it is trusted:

| Key | Value |
|---|---|
| `experiment.<name>` | the start request's `experiments.<name>`, the variant's name; read it with `useVariant(name)` |

Read them with `useAgentInfo((info) => info["caller.phoneNumber"])`. The caller is the
first participant who is a person, a phone line or a connector; another agent or a
recorder in the room is not. Do not log phone numbers or other caller data.

## The call's identity

`useSession().call` is set on every route. Read the call's identity there, never from
`process.env`:

| Route | `call.sessionId` | `call.scratchDir` |
|---|---|---|
| Managed runner | the start request's `sessionId` | a directory of its own, removed when the call ends |
| Direct join | `CURB_SESSION_ID`, else the room name | a directory of its own, removed when the call ends |
| LiveKit worker (`curb start`, built artifact) | the room name | a directory of its own, removed when the call ends |
| `curb dev` | the preview conversation's id (`preview-…`), typed or spoken; a rewind keeps it | absent |

## Ending a call from the agent side

The voice session gives the model the `end_call` tool by registering a hang-up for the
call. The registration is what makes the tool exist: it is compiled into the model's
context while a voice call is attached and removed when the call ends. A conversation
without voice (typed preview chat) has no `end_call`, and the model is not told about it
either.

The tool fires mid-turn, before its `goodbye` is said: the session says the goodbye once
the tool ran, as the end of the same reply. A model that wrote the goodbye as text in the
same step has said its first sentences by then; the session says only the rest, so the
caller hears no sentence twice. So the disconnect waits for that reply's
`waitForPlayout()`, LiveKit's own signal that every frame of the reply has been handed to
the published track. It is the same signal that decides whether a reply is committed whole
or truncated to the words that actually played, so a goodbye is never cut off, and a user
who talks over the closing line cancels the hang-up instead of being hung up on. The model
then reads that the call is still on, in its context, until it calls `end_call` again. That
cancellation happens once per call: a second `end_call` hangs up after its goodbye even if
it is talked over too, so a voicemail menu or an announcement that never stops talking
cannot hold the call open. The receiver's own jitter buffer (tens of
milliseconds after the last frame leaves the agent) is not observable from this side and
is not compensated for with a timer.

After the disconnect the session closes normally: the room is left, and a hosted
single-call runner reaches the end of its work and exits 0, the ordinary "completed"
outcome, with no separate signal.

## When the model talks about a tool instead of calling it

A model on a call sometimes says what it is doing without doing it. The session catches
one form, the one it can tell for certain from what the model did:

- **A tool call written as words.** A spoken step whose text names one of its tools
  (`add_to_list(reason=...)`) is never said from the name on. A typed reply is not
  filtered. The model is asked once
  more, with a note that the reply was not said; a second such step ends the turn with
  the fixed apology. Only names nobody says in a sentence are matched: ones with an
  underscore, a digit or an inner capital.

There is no second model request that reads a reply and calls a tool it seems to announce.
Whether "Dann richte ich das passende für Sie ein." is a promise for after the caller's
answer or a claim that it is happening now cannot be told reliably, and a wrong guess runs an
action nobody asked for, which cannot be taken back. Such a check existed from 1.26 to 1.34
and opened tickets and booked callbacks the caller never asked for. Write the agent's tools
so the model calls them in the step it decides to act (the voice rules already say so: call
tools without words), and let a missed action be asked for again on the next turn.

## Failure behavior

`curb start` fails before registering when a LiveKit credential is missing, naming it. A
dispatched job whose room has no name fails, saying so. A call whose voice session cannot
start (a provider key missing, for example) fails with the cause, and its conversation
recording is still finished. Closing a call attempts every cleanup step and logs whatever
it left behind; a failed cleanup never ends the process.

## Upgrade a project with `src/orchestration/`

Projects scaffolded before this change carry `src/orchestration/agent.ts`, `session.ts` and
`worker.ts`. No route loads them any more, and `curb check` warns
`AGENT_ORCHESTRATION_IGNORED`. Delete the directory, then:

- Move voice settings to the places in the table above.
- If `worker.ts` exported an `agentName` other than the project's package name, set
  `CURB_AGENT_NAME` to it so LiveKit dispatch keeps finding the worker.
- The info keys `worker.ts` set keep working, now set by the framework (see below).

## Next steps

- [Self-hosting](./hosting.md): run the session on your own servers.
- [Architecture](./architecture.md): what runs where.
