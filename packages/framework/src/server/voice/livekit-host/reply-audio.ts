/**
 * Which reply each stretch of the agent's audio is: an ID bound to the audio itself, not guessed
 * from captions or clocks.
 *
 * The agent's voice reaches the call in segments: every frame from a reply's first one to its
 * `flush` is one segment, and the output under it reports each segment's playout once, in order,
 * with whether it was cut. The wrapper below names each segment as its first frame passes, with
 * the speech LiveKit is playing at that moment, so the call's record (and a media relay, through
 * `started`) knows the reply before any of its audio is heard, and the interruption events can
 * name the segment that was actually cut.
 */

import type { AudioFrame } from "@livekit/rtc-node";
import { voice } from "@livekit/agents";
import type { ReplyLevel } from "./noise-guard.js";

/** A speech LiveKit created, as far as this module reads it. */
export type ReplySpeech = {
  readonly id: string;
  readonly chatItems: readonly { readonly id: string }[];
  /** Set as soon as the speech is to be cut, before its audio is dropped. */
  readonly interrupted?: boolean;
};

/** One segment of the agent's audio. */
type Segment = {
  readonly replyId: string;
  readonly speechId: string | null;
  /** Whether any of it could have reached the caller: not while the output is paused, and not
   * when it was cut with nothing played. */
  reached: boolean;
  /** Set once the output below reports its playout: whether it was cut. */
  interrupted?: boolean;
  /** The loudest speech heard while it played, on a call that measures it. */
  level?: ReplyLevel;
};

export type ReplyAudioStart = {
  /** Unique within the call and never reused: one per segment of audio. */
  replyId: string;
  /** The LiveKit speech the audio is, or null for audio no speech was playing. */
  speechId: string | null;
};

export type ReplyAudio<Speech extends ReplySpeech = ReplySpeech> = {
  /** Wrap the session's audio output; the outermost wrapper sees what LiveKit sends. */
  output(next: voice.AudioOutput): voice.AudioOutput;
  /** A speech LiveKit created, to find the reply of its chat items later. */
  speechCreated(speech: Speech): void;
  /** The speech `itemId` is an item of, or undefined when LiveKit did not say. */
  speechOf(itemId: string): Speech | undefined;
  /** The reply whose cut audio `itemId` is, or null when none of its audio was cut playing. */
  interruptedReply(itemId: string): string | null;
  /** The reply of `speechId` whose audio was cut, or null when none of it was cut playing. */
  interruptedSpeech(speechId: string): string | null;
  /** Whether any audio of `speechId` could have reached the caller. */
  reached(speechId: string): boolean;
  /** The reply that was playing when LiveKit paused the output, or null when none was. */
  pausedReply(): string | null;
  /** Speech heard over the segment playing now. */
  heard(level: ReplyLevel): void;
  /** The loudest speech heard over the segment `replyId`, or with no `replyId`, over the segment
   * of `speechId` whose playout is not reported yet. Undefined when none was heard, or there is no
   * such segment: a reply, or the step after a tool call, that was stopped before it spoke. */
  levelOf(replyId: string | null, speechId: string | undefined): ReplyLevel | undefined;
};

/** How many speeches stay findable: an interrupted reply is reported right after it is cut. */
const SPEECHES_KEPT = 32;

export function createReplyAudio<Speech extends ReplySpeech = ReplySpeech>(options: {
  /** The speech LiveKit is playing now (`session._activity.currentSpeech`). */
  currentSpeech: () => string | undefined;
  /** A segment's first frame is about to go out. */
  started: (start: ReplyAudioStart) => void;
  /** LiveKit paused the output, which it does for the caller's voice only. */
  paused?: () => void;
  /** LiveKit let the output play again. */
  resumed?: () => void;
}): ReplyAudio<Speech> {
  const speeches: Speech[] = [];
  /** Every segment of a speech, oldest first. */
  const bySpeech = new Map<string, Segment[]>();
  /** Segments sent whose playout the output below has not reported yet, oldest first. */
  const unfinished: Segment[] = [];
  let anonymous = 0;
  /** What a pause stopped: a segment, or (paused before any audio) the next one to open. */
  let paused: Segment | "next" | null = null;
  /** Whether the output is paused now: what is sent to it then does not play. */
  let silent = false;

  const openSegment = (): Segment => {
    const speechId = options.currentSpeech() ?? null;
    let replyId: string;
    if (speechId === null) {
      anonymous += 1;
      replyId = `reply_${anonymous}`;
    } else {
      const segments = bySpeech.get(speechId) ?? [];
      bySpeech.set(speechId, segments);
      replyId = segments.length === 0 ? speechId : `${speechId}.${segments.length + 1}`;
    }
    const segment: Segment = { replyId, speechId, reached: !silent };
    if (speechId !== null) bySpeech.get(speechId)!.push(segment);
    unfinished.push(segment);
    if (paused === "next") paused = segment;
    options.started({ replyId, speechId });
    return segment;
  };

  class ReplyAudioOutput extends voice.AudioOutput {
    constructor(private readonly next: voice.AudioOutput) {
      super(next.sampleRate, next, { pause: true });
    }
    override async captureFrame(frame: AudioFrame): Promise<void> {
      // A segment is what the output counts as one: from a frame after a flush to the next flush.
      // A clear does not end it, so a frame between a clear and its flush is still the cut one.
      const before = this.capturedPlayoutSegments;
      await super.captureFrame(frame);
      if (this.capturedPlayoutSegments > before) openSegment();
      await this.next.captureFrame(frame);
    }
    override flush(): void {
      super.flush();
      this.next.flush();
    }
    override abandonOpenSegment(): void {
      super.abandonOpenSegment();
    }
    clearBuffer(): void {
      this.next.clearBuffer();
    }
    override onPlaybackFinished(event: voice.PlaybackFinishedEvent): void {
      const segment = unfinished.shift();
      if (segment) {
        segment.interrupted = event.interrupted;
        if (event.interrupted && event.playbackPosition === 0) segment.reached = false;
      }
      super.onPlaybackFinished(event);
    }
    override pause(): void {
      paused = unfinished[0] ?? "next";
      silent = true;
      options.paused?.();
      super.pause();
    }
    override resume(): void {
      silent = false;
      // LiveKit also resumes just before it drops the audio of a speech it interrupted.
      for (const segment of unfinished) {
        if (!speeches.findLast((speech) => speech.id === segment.speechId)?.interrupted) segment.reached = true;
      }
      options.resumed?.();
      super.resume();
    }
  }

  // Its last segment, if that is what was cut: a reply cut before its next step spoke has only
  // segments that played to their end.
  const interruptedSpeech = (speechId: string): string | null => {
    const last = bySpeech.get(speechId)?.at(-1);
    return last?.interrupted === true ? last.replyId : null;
  };

  const speechOf = (itemId: string) => speeches.findLast((s) => s.chatItems.some((item) => item.id === itemId));

  return {
    output: (next) => new ReplyAudioOutput(next),
    speechCreated(speech) {
      speeches.push(speech);
      const dropped = speeches.splice(0, Math.max(0, speeches.length - SPEECHES_KEPT));
      for (const old of dropped) bySpeech.delete(old.id);
    },
    speechOf,
    interruptedReply(itemId) {
      const speech = speechOf(itemId);
      return speech ? interruptedSpeech(speech.id) : null;
    },
    interruptedSpeech,
    reached: (speechId) => bySpeech.get(speechId)?.some((segment) => segment.reached) ?? false,
    pausedReply() {
      const reply = paused === null || paused === "next" ? null : paused.replyId;
      paused = null;
      return reply;
    },
    heard(level) {
      const playing = unfinished[0];
      if (playing && (!playing.level || level.speechDbfs > playing.level.speechDbfs)) playing.level = level;
    },
    levelOf(replyId, speechId) {
      if (replyId === null) return unfinished.find((segment) => segment.speechId === speechId && speechId !== undefined)?.level;
      for (const segments of bySpeech.values()) {
        const segment = segments.find((candidate) => candidate.replyId === replyId);
        if (segment) return segment.level;
      }
      return undefined;
    },
  };
}
