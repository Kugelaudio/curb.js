import { describe, expect, it } from "vitest";
import { createReplyCuts, type CuttableSpeech } from "./reply-cut.js";

function speech() {
  const callbacks: (() => void)[] = [];
  const handle = {
    interrupted: false,
    _interruptSource: undefined as CuttableSpeech["_interruptSource"],
    addDoneCallback: (callback: () => void) => void callbacks.push(callback),
    /** As LiveKit does it: the first cause stands. */
    interrupt(source: CuttableSpeech["_interruptSource"]) {
      if (handle.interrupted) return;
      handle.interrupted = true;
      handle._interruptSource = source;
    },
    done: () => callbacks.forEach((callback) => callback()),
  };
  return handle;
}

describe("why a reply was cut", () => {
  it.each(["audio_activity", "user_turn"] as const)("is the caller for LiveKit's %s, and stays so when they then hang up", (source) => {
    const cuts = createReplyCuts();
    const reply = speech();
    cuts.speechCreated(reply);
    reply.interrupt(source);
    cuts.callEnding();
    reply.done();
    expect(cuts.causeOf(reply)).toBe("caller_speech");
  });

  it("is the call's end for a reply still going then, however late it is reported", () => {
    const cuts = createReplyCuts();
    const reply = speech();
    cuts.speechCreated(reply);
    cuts.callEnding();
    reply.interrupt("programmatic");
    reply.done();
    expect(cuts.causeOf(reply)).toBe("call_ended");
  });

  it("is the call's end when the audio went away under a reply nobody interrupted", () => {
    const cuts = createReplyCuts();
    const reply = speech();
    cuts.speechCreated(reply);
    cuts.callEnding();
    reply.done();
    expect(cuts.causeOf(reply)).toBe("call_ended");
  });

  it("is not the call's end for a reply that code had stopped before it", () => {
    const cuts = createReplyCuts();
    const reply = speech();
    cuts.speechCreated(reply);
    reply.interrupt("programmatic");
    cuts.callEnding();
    expect(cuts.causeOf(reply)).toBe("other");
  });

  it("is the call's end for a reply begun after the caller left, until they come back", () => {
    const cuts = createReplyCuts();
    cuts.callEnding();
    const unheard = speech();
    cuts.speechCreated(unheard);
    expect(cuts.causeOf(unheard)).toBe("call_ended");
    cuts.callerReturned();
    unheard.interrupt("programmatic");
    expect(cuts.causeOf(unheard)).toBe("other");
  });

  describe("on an output the caller's voice pauses", () => {
    const pausedReply = () => {
      const cuts = createReplyCuts();
      const reply = speech();
      cuts.speechCreated(reply);
      cuts.paused(reply);
      return { cuts, reply };
    };

    it("is the caller when the call ends during the pause", () => {
      const { cuts, reply } = pausedReply();
      cuts.callEnding();
      reply.interrupt("programmatic");
      cuts.resumed();
      reply.done();
      expect(cuts.causeOf(reply)).toBe("caller_speech");
    });

    it("is the caller when the audio goes away during the pause and nobody interrupts the reply", () => {
      const { cuts, reply } = pausedReply();
      cuts.callEnding();
      cuts.resumed();
      reply.done();
      expect(cuts.causeOf(reply)).toBe("caller_speech");
    });

    it("is the caller when code stops the reply during the pause", () => {
      const { cuts, reply } = pausedReply();
      reply.interrupt("programmatic");
      cuts.resumed();
      expect(cuts.causeOf(reply)).toBe("caller_speech");
    });

    it("is what stopped the reply later once it has played on", () => {
      const hungUp = pausedReply();
      hungUp.cuts.resumed();
      hungUp.cuts.callEnding();
      hungUp.reply.interrupt("programmatic");
      expect(hungUp.cuts.causeOf(hungUp.reply)).toBe("call_ended");

      const typed = pausedReply();
      typed.cuts.resumed();
      typed.reply.interrupt("programmatic");
      expect(typed.cuts.causeOf(typed.reply)).toBe("other");
    });

    it("says nothing of the next reply", () => {
      const { cuts, reply } = pausedReply();
      reply.interrupt("user_turn");
      const next = speech();
      cuts.speechCreated(next);
      cuts.resumed();
      reply.done();
      cuts.callEnding();
      next.interrupt("programmatic");
      expect(cuts.causeOf(reply)).toBe("caller_speech");
      expect(cuts.causeOf(next)).toBe("call_ended");
    });

    it("is not the caller for a pause after the call had ended", () => {
      const cuts = createReplyCuts();
      const reply = speech();
      cuts.speechCreated(reply);
      cuts.callEnding();
      cuts.paused(reply);
      expect(cuts.causeOf(reply)).toBe("call_ended");
    });
  });

  it("goes by the call alone when no speech is known for the reply", () => {
    const cuts = createReplyCuts();
    expect(cuts.causeOf(undefined)).toBe("other");
    cuts.callEnding();
    expect(cuts.causeOf(undefined)).toBe("call_ended");
  });
});
