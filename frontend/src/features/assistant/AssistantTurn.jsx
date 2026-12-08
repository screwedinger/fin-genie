import { useToast } from "../../hooks/useToast.js";
import React, { useState } from "react";
import { AssistantIcon } from "./AssistantIcon.jsx";
import { CALCULATIONS } from "./catalog.js";
import { CHAT_DISCLAIMER } from "./chatService.js";
import { AssistantExhibits } from "./AssistantExhibits.jsx";
import { ReportEvidence } from "../ai-v2/components/ReportEvidence.jsx";
import { formatExact } from "../ai-v2/decimal.js";

function inlineText(text) {
  return text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part, index) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={index}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return <code key={index}>{part.slice(1, -1)}</code>;
    }
    return part;
  });
}

// Render the provider's basic text formatting using escaped React text nodes.
function AnswerText({ text }) {
  const blocks = [];
  for (const line of text.split(/\r?\n/)) {
    const content = line.trim();
    if (!content) {
      if (blocks.at(-1)?.kind !== "space")
        blocks.push({ kind: "space", lines: [] });
      continue;
    }

    const heading = content.match(/^#{1,6}\s+(.+)$/);
    const bullet = content.match(/^[-*•]\s+(.+)$/);
    const kind = heading ? "heading" : bullet ? "list" : "paragraph";
    const value = heading?.[1] ?? bullet?.[1] ?? content;
    const last = blocks.at(-1);
    if (kind !== "heading" && last?.kind === kind) last.lines.push(value);
    else blocks.push({ kind, lines: [value] });
  }

  return (
    <div className="fg-chat-answer-text">
      {blocks.map(({ kind, lines }, index) => {
        if (kind === "heading")
          return <h3 key={index}>{inlineText(lines[0])}</h3>;
        if (kind === "list") {
          return (
            <ul key={index}>
              {lines.map((line, item) => (
                <li key={item}>{inlineText(line)}</li>
              ))}
            </ul>
          );
        }
        if (kind === "paragraph")
          return <p key={index}>{inlineText(lines.join("\n"))}</p>;
        return null;
      })}
    </div>
  );
}

function SourceReferences({ sourceRefs, document }) {
  return (
    <div>
      <h4>Source references</h4>
      <ul className="fg-chat-evidence">
        {sourceRefs.map((source, index) => (
          <li key={index}>
            <strong>
              {source.document_id === document?.id
                ? document.original_filename
                : source.document_id}
            </strong>
            {source.sheet_name && <p>Sheet {source.sheet_name}</p>}
            {source.source_rows.length > 0 && (
              <p>
                {source.source_rows.length === 1 ? "Row" : "Rows"}{" "}
                {source.source_rows.join(", ")}
              </p>
            )}
            {source.field_paths.length > 0 && (
              <p className="fg-chat-fields">
                Fields <code>{source.field_paths.join(", ")}</code>
              </p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function CalculationMethods({ calculationIds }) {
  return (
    <div>
      <h4>Calculation methodology</h4>
      <ul className="fg-chat-evidence">
        {[...new Set(calculationIds)].map((id) => {
          const calculation = Object.hasOwn(CALCULATIONS, id)
            ? CALCULATIONS[id]
            : null;
          return (
            <li key={id}>
              <strong>{calculation?.title ?? "Calculation"}</strong>
              {calculation && <p>{calculation.method}</p>}
              <code>{id}</code>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Answer({
  response,
  document,
  context,
  onRegenerate,
  regenerateDisabled,
}) {
  const [copyResult, setCopyResult] = useState(null);
  const notify = useToast();
  const v2 = response.version === "2.0";
  const copyStatus =
    copyResult?.response === response ? copyResult.message : "";
  const first = v2 ? response.blocks[0] : null;
  const standaloneLimit =
    first?.type === "unavailable" && response.blocks.length === 1;
  const intro =
    first?.type === "text"
      ? first.markdown
      : standaloneLimit
        ? first.reason
        : response.text;
  const blocks = v2
    ? response.blocks.slice(first?.type === "text" || standaloneLimit ? 1 : 0)
    : [];
  const repeated = new Set(
    blocks.flatMap((block) =>
      block.type === "unavailable" ? [block.reason, ...block.limitations] : [],
    ),
  );
  if (standaloneLimit) repeated.add(first.reason);
  const limitations = v2
    ? [
        ...new Set([
          ...response.limitations,
          ...(standaloneLimit ? first.limitations : []),
        ]),
      ].filter((note) => !repeated.has(note))
    : [];

  async function copyResponse() {
    const metrics = blocks.flatMap((block) =>
      block.type === "metrics"
        ? block.items.map(
            (metric) =>
              `${metric.label}: ${metric.status === "available" ? formatExact(metric.value, metric.unit) : metric.reason}`,
          )
        : [],
    );
    try {
      await navigator.clipboard.writeText(
        [intro, metrics.join("\n"), response.disclaimer]
          .filter(Boolean)
          .join("\n\n"),
      );
      setCopyResult({ response, message: "Copied" });
      notify("Response copied.");
    } catch {
      setCopyResult({
        response,
        message: "Copy unavailable. Select the response text to copy it.",
      });
      notify("Could not copy the response.", "error");
    }
  }

  return (
    <>
      <AnswerText text={intro} />
      {blocks.length > 0 && (
        <AssistantExhibits
          blocks={blocks}
          context={context}
          Text={AnswerText}
        />
      )}
      {limitations.length > 0 && (
        <details className="fg-chat-exhibit">
          <summary>Limitations</summary>
          <div>
            <ul>
              {limitations.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </div>
        </details>
      )}
      {response.disclaimer &&
        (!v2 || response.disclaimer !== CHAT_DISCLAIMER) && (
          <p className="fg-chat-disclaimer">{response.disclaimer}</p>
        )}
      {!v2 &&
        (response.source_refs.length > 0 ||
          response.calculation_ids.length > 0) && (
          <details className="fg-chat-details">
            <summary>
              <AssistantIcon name="sources" size={15} />
              Answer evidence
              <AssistantIcon name="chevron" size={14} />
            </summary>
            <div className="fg-chat-provenance">
              {response.source_refs.length > 0 && (
                <SourceReferences
                  sourceRefs={response.source_refs}
                  document={document}
                />
              )}
              {response.calculation_ids.length > 0 && (
                <CalculationMethods calculationIds={response.calculation_ids} />
              )}
            </div>
          </details>
        )}
      <div className="fg-chat-answer-actions">
        <button
          type="button"
          className={`fg-chat-quiet${v2 ? " fg-chat-icon-button" : ""}`}
          aria-label="Copy response"
          title={v2 ? "Copy response" : undefined}
          onClick={copyResponse}
        >
          <AssistantIcon
            name={copyStatus === "Copied" ? "check" : "copy"}
            size={15}
          />
          {!v2 && "Copy response"}
        </button>
        {onRegenerate && (
          <button
            type="button"
            className={`fg-chat-quiet${v2 ? " fg-chat-icon-button" : ""}`}
            aria-label="Regenerate answer"
            title={v2 ? "Regenerate answer" : undefined}
            disabled={regenerateDisabled}
            onClick={onRegenerate}
          >
            <AssistantIcon name="retry" size={15} />
            {!v2 && "Regenerate answer"}
          </button>
        )}
        {v2 && (
          <ReportEvidence
            context={context}
            label="Sources"
            sourceRefs={response.source_refs}
            calculationIds={response.calculation_ids}
          />
        )}
        <span role="status">{copyStatus}</span>
      </div>
    </>
  );
}

export function AssistantTurn({
  turn,
  document,
  context,
  editing,
  editDisabled,
  onEdit,
  retryDisabled,
  onRetry,
  onRegenerate,
}) {
  const progress = turn.activity?.at(-1);
  return (
    <article className="fg-chat-turn">
      <div className="fg-chat-user-message">
        <div className="fg-chat-user-label">
          <span className="fg-chat-message-label">You</span>
          <button
            type="button"
            className="fg-chat-quiet fg-chat-icon-button"
            aria-label="Edit question"
            title="Edit question"
            aria-pressed={editing}
            disabled={editDisabled}
            onClick={onEdit}
          >
            <AssistantIcon name="edit" size={15} />
          </button>
        </div>
        <p className="fg-chat-user-bubble">{turn.message}</p>
      </div>
      <div className="fg-chat-assistant-message">
        <span className="fg-chat-avatar">
          <AssistantIcon name="sparkle" size={19} />
        </span>
        <div className="fg-chat-reply">
          <div className="fg-chat-message-label">FinGenie</div>
          {turn.response && (
            <Answer
              key={`answer-${turn.revision}`}
              context={context}
              response={turn.response}
              document={document}
              onRegenerate={onRegenerate}
              regenerateDisabled={retryDisabled}
            />
          )}
          {turn.status === "pending" && (
            <div className="fg-chat-pending" role="status">
              <span className="fg-chat-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              {progress ??
                (turn.response
                  ? "Waiting for the revised answer…"
                  : "Waiting for the response…")}
            </div>
          )}
          {turn.status === "failed" && (
            <div className="fg-chat-error">
              <p role="status">{turn.failure.message}</p>
              {turn.failure.retryable && (
                <button
                  type="button"
                  className="fg-chat-quiet"
                  disabled={retryDisabled}
                  onClick={onRetry}
                >
                  <AssistantIcon name="retry" size={16} />
                  {turn.response ? "Retry regeneration" : "Retry question"}
                </button>
              )}
            </div>
          )}
          {turn.status !== "pending" && progress && (
            <details
              className="fg-chat-details fg-chat-activity"
              key={`activity-${turn.revision ?? turn.status}`}
            >
              <summary>
                <AssistantIcon name="flow" size={15} />
                Processing activity
                <AssistantIcon name="chevron" size={13} />
              </summary>
              <ol>
                {turn.activity.map((step, index) => (
                  <li key={index}>{step}</li>
                ))}
              </ol>
            </details>
          )}
        </div>
      </div>
    </article>
  );
}
