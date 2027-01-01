import { CalendarIcon, MessageCircleIcon, PhoneIcon, UserIcon } from "lucide-react";
import type { CallPath } from "./call-path.js";
import type { BlockPreviewProps } from "./types.js";

/**
 * A card for a way to a person: what starts it, whose phone rings, and where each of the two
 * outcomes leads. The side the conversation is on is marked. Styles: `.ctx-path*`.
 */
export function CallPathView({ payload, api }: BlockPreviewProps<CallPath>) {
  const { tool, ring, taken, notTaken } = payload;
  const asksFirst = taken.when === "They say yes";
  const RingIcon = asksFirst ? MessageCircleIcon : PhoneIcon;
  return (
    <section className="ctx-path" aria-label={payload.title}>
      <div className="ctx-path-head">
        <span className="ctx-situation-icon" aria-hidden="true">
          <PhoneIcon />
        </span>
        <div className="ctx-situation-about">
          <h3 className="ctx-situation-when">{payload.title}</h3>
          <p className="ctx-situation-note">{payload.note}</p>
        </div>
        {api.canTry(tool) ? (
          <button
            type="button"
            className="ctx-situation-try"
            aria-label={`Try ${tool}`}
            aria-haspopup="dialog"
            onClick={() => api.onTry(tool)}
          >
            Try
          </button>
        ) : null}
      </div>
      <p className="ctx-path-label">Starts when</p>
      <ul className="ctx-path-starts">
        {payload.startsWhen.map((reason) => (
          <li key={reason}>{reason}</li>
        ))}
      </ul>
      <div className="ctx-path-box">
        <RingIcon aria-hidden="true" />
        <PathText {...ring} />
      </div>
      <div className="ctx-path-fork" aria-hidden="true" />
      <ul className="ctx-path-ways">
        <li>
          <p className="ctx-path-if">{taken.when}</p>
          <div className="ctx-path-box">
            <UserIcon aria-hidden="true" />
            <PathText {...taken} />
          </div>
        </li>
        <li>
          <p className="ctx-path-if">{notTaken.when}</p>
          <div className="ctx-path-box" data-now={payload.notTakenNow || undefined}>
            <CalendarIcon aria-hidden="true" />
            <PathText {...notTaken} note={payload.notTakenNow ? `Happening now. ${notTaken.note}` : notTaken.note} />
          </div>
        </li>
      </ul>
    </section>
  );
}

function PathText({ title, note }: { title: string; note: string }) {
  return (
    <div>
      <p className="ctx-situation-when">{title}</p>
      <p className="ctx-situation-note">{note}</p>
    </div>
  );
}
