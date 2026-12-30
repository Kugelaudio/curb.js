/**
 * The call a voice session serves, whatever carries its audio.
 *
 * The framework's one voice session (`startVoiceAgent`, `livekit-host/host.ts`) needs five
 * things from a call: who is on it, when someone joins or leaves, when the agent itself
 * lost it, a way to wire the LiveKit `AgentSession`'s audio and transcripts to it, and a
 * phone line's transfer track. Two transports provide them:
 *
 * - a LiveKit room (`livekit-host/livekit-call-room.ts`): `curb start`'s worker, the built
 *   artifact's direct-join and managed modes, and a browser call when the environment names
 *   a LiveKit (`LIVEKIT_URL`, `CURB_REALTIME_SESSION_URL`);
 * - the page's own socket (`local-host/local-call-room.ts`): a browser call with no LiveKit
 *   configured, `curb dev`'s default. Raw PCM over a WebSocket, no WebRTC, no media server,
 *   so the dev loop runs wherever a WebSocket does, a browser-hosted Node runtime included.
 *
 * Everything above this seam (turn-taking, interruption, the opening, end_call, clips) is
 * the same code on both, which is what keeps a local call honest about production.
 */

import type { voice } from "@livekit/agents";
import type { AudioFrame } from "@livekit/rtc-node";
import type { CallParticipant } from "./livekit-host/call-opening.js";
import type { TransferAudioSink } from "./livekit-host/transfer-audio.js";
import type { GuardTrace } from "./guard-trace.js";
import type { Aside } from "./livekit-host/waiting-line.js";

/** How a call opens its session: the agent, and what to do with a message typed into it. */
export type CallSessionStart = {
  session: voice.AgentSession;
  agent: voice.Agent;
  /** A message the caller typed on the call's own channel (LiveKit's chat topic). A local call
   * has none: its page types on the conversation's socket, which reaches `sendText`. */
  onTypedText: (session: voice.AgentSession, text: string) => Promise<void>;
};

export interface VoiceCallRoom {
  /** The call's name: the LiveKit room, or the local call's id. Clips and logs use it. */
  readonly name: string;
  /** Everyone on the call besides the agent, right now. */
  participants(): Iterable<CallParticipant>;
  onParticipantConnected(listener: (participant: CallParticipant | undefined) => void): void;
  onParticipantDisconnected(listener: (participant: CallParticipant | undefined) => void): void;
  /** The AGENT lost the call; there is nothing left to keep alive. */
  onDisconnected(listener: (reason: string) => void): void;
  /** Wire `session`'s audio and transcripts to this call and start it. */
  startSession(start: CallSessionStart): Promise<void>;
  /**
   * The next frame of the agent's voice begins the reply `replyId` (`livekit-host/reply-audio.ts`).
   * A call that carries the agent's voice to someone who scores it per reply tells them here,
   * before the frame; the others need not implement it.
   */
  replyAudioStarting?(replyId: string): void;
  /**
   * For a call whose audio passes through this process, the relay's and the page's own. Every
   * frame of the caller's microphone goes through `filter` before the session hears it. Called
   * once the session has started.
   */
  filterMicrophone?(filter: (frame: AudioFrame) => AudioFrame): void;
  /** Attach the call's opt-in diagnostic trace to its audio playout. */
  setGuardTrace?(trace: GuardTrace | undefined): void;
  /** Stops the caller's speaker without ending the reply; `releaseReply` plays on from the same
   * sample. False when nothing is playing. */
  holdReply?(): boolean;
  releaseReply?(): void;
  /**
   * The sid of the track the agent's voice is published on, the one the others on the call
   * receive it as; undefined before it is published, and on a relay that did not name it. Only a
   * call whose voice is published as a track (a LiveKit room, or a relay's) implements it.
   */
  agentAudioTrackSid?(): string | undefined;
  /**
   * Resolves with that sid once the track is published and its audio goes out, at once when it
   * already is; with undefined when it never will be (the publish failed or the call closed
   * first). Never rejects. Implemented together with `agentAudioTrackSid`.
   */
  agentAudioTrackPublished?(): Promise<string | undefined>;
  /** The track a phone caller hears a transfer's announcement and ringback on. */
  publishTransferTrack(): Promise<TransferAudioSink>;
  /** Plays `frames` on the agent's own voice, outside the reply the session is sending: a waiting
   * line (`livekit-host/waiting-line.ts`). Null when it cannot
   * play them now. A room without it says none. */
  playAside?(frames: AudioFrame[]): Aside | null;
  disconnect(): Promise<void>;
}
