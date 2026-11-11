import { useEffect, useState } from "react";
import type { DocView, TranslateRequest, TranslateScope } from "./types";
import { cn } from "./format";
import { Button, Dialog, Field, Input } from "./ui";

export interface TranslateAvailability {
  available: boolean;
  reason: string;
}

export interface TranslateDialogProps {
  open: boolean;
  document: DocView | null;
  model: string;
  hasKey: boolean;
  readOnly: boolean;
  availability: TranslateAvailability | null;
  busy: boolean;
  onClose: () => void;
  onOpenSettings: () => void;
  onConfirm: (request: TranslateRequest) => Promise<void>;
}

const SCOPES: Array<{ value: TranslateScope; title: string; hint: string; testId: string }> = [
  { value: "body", title: "仅正文", hint: "默认：翻译到参考文献之前，参考文献保持原文", testId: "translate-scope-body" },
  { value: "all", title: "全文", hint: "包含参考文献与附录，逐页全部翻译", testId: "translate-scope-all" },
  { value: "custom", title: "自定义页码", hint: "选择起始页和结束页", testId: "translate-scope-custom" },
];

/**
 * "Start translation" dialog: scope choice and the guard rails
 * (saved key, engine availability). Never starts a request on
 * open; the user must confirm.
 */
export function TranslateDialog({
  open,
  document,
  model,
  hasKey,
  readOnly,
  availability,
  busy,
  onClose,
  onOpenSettings,
  onConfirm,
}: TranslateDialogProps) {
  const [scope, setScope] = useState<TranslateScope>("body");
  const [startPage, setStartPage] = useState("1");
  const [endPage, setEndPage] = useState("1");
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    if (!open) return;
    setScope(document?.translationExists ? "custom" : "body");
    setStartPage("1");
    setEndPage(String(document?.pageCount || 1));
    setConfirming(false);
  }, [open]);

  if (!document) return null;

  const first = Number(startPage);
  const last = Number(endPage);
  const pagesValid = scope !== "custom" || (
    Number.isInteger(first) && Number.isInteger(last) && first >= 1 && last >= first &&
    (document.pageCount <= 0 || last <= document.pageCount)
  );
  const pageRange = first === last ? String(first) : `${first}-${last}`;
  const engineBlocked = availability !== null && !availability.available;
  const blockedReason = engineBlocked
    ? availability?.reason || "本机翻译引擎不可用"
    : !hasKey
        ? "尚未保存 API Key，请先在设置中保存"
        : readOnly
          ? "资料库处于只读保护，无法写入任务"
          : "";
  const canStart = !blockedReason && pagesValid && !busy && !confirming;
  return (
    <Dialog
      open={open}
      title="开始翻译"
      onClose={onClose}
      testId="translate-dialog"
      width={520}
      footer={
        <>
          <div className="dialog__spacer" />
          <Button variant="quiet" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={!canStart}
            data-testid="translate-confirm"
            onClick={() => {
              void (async () => {
                setConfirming(true);
                try {
                  await onConfirm({ scope, pages: scope === "custom" ? pageRange : "", force: Boolean(document.translationExists) });
                } finally {
                  setConfirming(false);
                }
              })();
            }}
          >
            {confirming ? "正在开始…" : "开始翻译"}
          </Button>
        </>
      }
    >
      <p className="dialog__note">
        <strong className="dialog__doc-title" title={document.title}>
          {document.title}
        </strong>
        {document.pageCount > 0 ? ` · 共 ${document.pageCount} 页` : ""}
        {model ? ` · 模型 ${model}` : ""}
      </p>

      <div className="scope-options" role="radiogroup" aria-label="翻译范围">
        {SCOPES.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={scope === option.value}
            className={cn("scope-option", scope === option.value && "scope-option--active")}
            data-testid={option.testId}
            onClick={() => setScope(option.value)}
          >
            <span className={cn("scope-option__radio", scope === option.value && "scope-option__radio--on")} />
            <span className="scope-option__text">
              <span className="scope-option__title">
                {option.title}
                {option.value === "body" ? <span className="scope-option__badge">推荐</span> : null}
              </span>
              <span className="scope-option__hint">{option.hint}</span>
            </span>
          </button>
        ))}
      </div>

      {scope === "custom" ? (
        <div className="scope-pages">
          <div className="field-row">
            <Field label="起始页" htmlFor="translate-start-page">
              <Input id="translate-start-page" type="number" min={1} max={document.pageCount || undefined}
                step={1} value={startPage} aria-label="起始页" invalid={!pagesValid}
                data-testid="translate-start-page" onChange={event => setStartPage(event.target.value)} />
            </Field>
            <Field label="结束页" htmlFor="translate-end-page">
              <Input id="translate-end-page" type="number" min={1} max={document.pageCount || undefined}
                step={1} value={endPage} aria-label="结束页" invalid={!pagesValid}
                data-testid="translate-end-page" onChange={event => setEndPage(event.target.value)} />
            </Field>
          </div>
          {!pagesValid ? <span className="dialog__error" role="alert">请输入有效整数页码，起始页不能大于结束页，且不能超过总页数。</span> : null}
        </div>
      ) : null}

      {blockedReason ? (
        <div className="dialog__warn">
          {blockedReason}
          <button type="button" className="link-btn" onClick={onOpenSettings}>
            打开设置
          </button>
        </div>
      ) : null}
    </Dialog>
  );
}
