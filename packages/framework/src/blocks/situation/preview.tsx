import { ChevronDownIcon, ZapIcon } from "lucide-react";
import { useId, useState } from "react";
import { resolveIcon } from "../../preview/icon.js";
import type { BlockPreviewApi, BlockPreviewProps } from "../types.js";
import type { SituationPayload, SituationStep } from "./definition.js";

/**
 * A card per situation: what starts it, and its numbered steps with the tool each one uses and
 * a button to try it. One that is not happening is folded. Styles: `.ctx-situation*`.
 */
export function SituationBlockPreview({ payload, api }: BlockPreviewProps<SituationPayload>) {
  const [opened, setOpened] = useState(false);
  const stepsId = useId();
  const foldable = payload.state === "other";
  const open = !foldable || opened;
  const Icon = resolveIcon(payload.icon) ?? ZapIcon;
  const head = (
    <>
      <span className="ctx-situation-icon" aria-hidden="true">
        <Icon />
      </span>
      <span className="ctx-situation-about">
        <span className="ctx-situation-when">{payload.when}</span>
        {payload.summary ? <span className="ctx-situation-note">{payload.summary}</span> : null}
        {payload.event ? <span className="ctx-situation-note">{payload.event}</span> : null}
      </span>
      {payload.state === "now" ? <span className="ctx-situation-now">Happening now</span> : null}
      {foldable ? <ChevronDownIcon className="ctx-situation-arrow" aria-hidden="true" /> : null}
    </>
  );
  return (
    <div className="ctx-situation">
      {/* Situations follow each other under one heading: the stylesheet hides the repeats. */}
      <h3 className="ctx-situation-heading">Use it when</h3>
      <section className="ctx-situation-card" data-state={payload.state} aria-label={payload.when}>
        {foldable ? (
          <button
            type="button"
            className="ctx-situation-head"
            aria-expanded={open}
            aria-controls={stepsId}
            onClick={() => setOpened(!opened)}
          >
            {head}
          </button>
        ) : (
          <div className="ctx-situation-head">{head}</div>
        )}
        <div id={stepsId} hidden={!open}>
          {payload.steps.length > 0 ? (
            <ol className="ctx-situation-steps">
              {payload.steps.map((step, index) => (
                <li key={index}>
                  <span className="ctx-situation-number" aria-hidden="true">
                    {index + 1}
                  </span>
                  <div className="ctx-situation-body">
                    <StepLine step={step} api={api} />
                    {step.options?.map((option, way) => (
                      <div key={way} className="ctx-situation-option">
                        {option.condition ? <p className="ctx-situation-note">{option.condition}</p> : null}
                        <StepLine step={option} api={api} />
                      </div>
                    ))}
                  </div>
                </li>
              ))}
            </ol>
          ) : null}
          {payload.also.length > 0 ? (
            <p className="ctx-situation-also">
              At any point it can also use:{" "}
              {payload.also.map((name, index) => (
                <span key={name}>
                  {index > 0 ? ", " : null}
                  {api.canTry(name) ? (
                    <button type="button" aria-haspopup="dialog" onClick={() => api.onTry(name)}>
                      {name}
                    </button>
                  ) : (
                    name
                  )}
                </span>
              ))}
            </p>
          ) : null}
        </div>
      </section>
    </div>
  );
}

function StepLine({ step, api }: { step: SituationStep; api: BlockPreviewApi }) {
  const tool = step.tool;
  return (
    <div className="ctx-situation-line">
      <div>
        <p className="ctx-situation-when">{step.title}</p>
        {tool ? <p className="ctx-situation-note">{tool}</p> : null}
      </div>
      {tool && api.canTry(tool) ? (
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
  );
}
