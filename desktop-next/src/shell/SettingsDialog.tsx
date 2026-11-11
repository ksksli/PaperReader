import { useCallback, useEffect, useRef, useState } from "react";
import type { Settings } from "./types";
import { Button, Checkbox, Dialog, Field, Input, Select } from "./ui";
import { IconChevronRight } from "./icons";

export interface SettingsDialogProps {
  open: boolean;
  settings: Settings | null;
  hasKey: boolean;
  readOnly: boolean;
  onClose: () => void;
  /** Persist a preference patch; resolves after the host accepted it. */
  onPatch: (patch: Partial<Settings>) => Promise<void>;
  onSaveKey: (key: string) => Promise<boolean>;
  /**
   * Optional native output-directory picker. The shell only passes it when the
   * bridge exposes `settings.pickDirectory()`; until then this dialog keeps the
   * plain path input + "恢复默认".
   */
  onPickDirectory?: () => Promise<string | null>;
}

const SERVICE_OPTIONS = [
  { value: "DeepSeek", label: "DeepSeek 官方 API" },
  { value: "OpenAI 兼容", label: "OpenAI 兼容协议" },
];

const LANG_IN_OPTIONS = [
  { value: "en", label: "英语 (en)" },
  { value: "ja", label: "日语 (ja)" },
  { value: "de", label: "德语 (de)" },
  { value: "fr", label: "法语 (fr)" },
  { value: "ru", label: "俄语 (ru)" },
];

const LANG_OUT_OPTIONS = [
  { value: "zh-CN", label: "简体中文 (zh-CN)" },
  { value: "zh-TW", label: "繁体中文 (zh-TW)" },
  { value: "en", label: "英语 (en)" },
  { value: "ja", label: "日语 (ja)" },
];

const SAVE_KEYS = [
  "service",
  "baseUrl",
  "model",
  "langIn",
  "langOut",
  "qps",
  "concurrency",
  "timeout",
  "scrollSpeed",
  "sortOrder",
  "authorized",
] as const;

function readSaveDir(settings: Settings): string {
  const withSaveDir = settings as Settings & { saveDir?: string; outputDirectory?: string };
  return withSaveDir.saveDir ?? withSaveDir.outputDirectory ?? "";
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function intInRange(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max;
}

type DraftPatch = { patch: Partial<Settings>; error: string };

/**
 * Diff the local draft against the last committed settings and validate the
 * result. Invalid drafts are reported instead of silently dropped: closing the
 * dialog must never lose a recent edit without feedback.
 */
function buildDraftPatch(draft: Settings, saveDir: string, settings: Settings): DraftPatch {
  const patch: Record<string, unknown> = {};
  for (const key of SAVE_KEYS) {
    if (draft[key] !== settings[key]) patch[key] = draft[key];
  }
  const saveDirValue = saveDir.trim();
  if (saveDirValue !== readSaveDir(settings)) patch.saveDir = saveDirValue;

  if ("baseUrl" in patch && !isHttpUrl(String(patch.baseUrl))) {
    return { patch: {}, error: "API Base URL 必须是 http/https 地址。" };
  }
  if ("model" in patch && !String(patch.model).trim()) {
    return { patch: {}, error: "模型名称不能为空。" };
  }
  if ("qps" in patch && !intInRange(Number(patch.qps), 1, 600)) {
    return { patch: {}, error: "QPS 须为 1–600 的整数。" };
  }
  if ("concurrency" in patch && !intInRange(Number(patch.concurrency), 1, 600)) {
    return { patch: {}, error: "并发数须为 1–600 的整数。" };
  }
  if ("timeout" in patch && !intInRange(Number(patch.timeout), 1, 600)) {
    return { patch: {}, error: "超时须为 1–600 秒。" };
  }
  if ("scrollSpeed" in patch && !intInRange(Number(patch.scrollSpeed), 1, 10)) {
    return { patch: {}, error: "滚动速度须为 1–10 的整数。" };
  }
  return { patch: patch as Partial<Settings>, error: "" };
}

/**
 * Settings dialog: four single-column modules (translation service / reading /
 * output / advanced). Ordinary preferences auto-save (debounced), the API key
 * is only written on the explicit "保存 Key" action, and closing the dialog
 * commits any pending valid draft first.
 */
export function SettingsDialog({
  open,
  settings,
  hasKey,
  readOnly,
  onClose,
  onPatch,
  onSaveKey,
  onPickDirectory,
}: SettingsDialogProps) {
  const [draft, setDraft] = useState<Settings | null>(settings);
  const [saveDir, setSaveDir] = useState("");
  const [pickingDirectory, setPickingDirectory] = useState(false);
  const [keyInput, setKeyInput] = useState("");
  const [savingKey, setSavingKey] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [savingSettings, setSavingSettings] = useState(false);
  const [saved, setSaved] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const wasOpen = useRef(false);

  // Latest values for async helpers (flush may run from a close/unmount
  // callback that would otherwise capture stale state). Assigned during render
  // so a close click in the same task always sees the newest draft.
  const stateRef = useRef({ draft, saveDir, settings, readOnly });
  stateRef.current = { draft, saveDir, settings, readOnly };

  const debounceRef = useRef<number | null>(null);
  const lastSentRef = useRef("");
  const inFlightRef = useRef<Promise<boolean> | null>(null);
  const closingRef = useRef(false);
  const flushRef = useRef<() => Promise<boolean>>(async () => true);

  const clearDebounce = () => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
  };

  useEffect(() => {
    if (open && !wasOpen.current) {
      setDraft(settings);
      setSaveDir(settings ? readSaveDir(settings) : "");
      setKeyInput("");
      setSaveError("");
      setAdvancedOpen(false);
      lastSentRef.current = "";
      closingRef.current = false;
    }
    wasOpen.current = open;
  }, [open, settings]);

  const update = <K extends keyof Settings>(key: K, value: Settings[K]) => {
    setDraft((current) => (current ? { ...current, [key]: value } : current));
  };

  /**
   * Commit the current valid draft. Returns false (and shows why) when the
   * draft is invalid or the host rejects it; callers must then keep the dialog
   * open instead of dropping the edit.
   */
  const flush = useCallback(async (): Promise<boolean> => {
    if (inFlightRef.current) return inFlightRef.current;
    clearDebounce();
    const current = stateRef.current;
    if (!current.draft || !current.settings || current.readOnly) return true;
    const { patch, error } = buildDraftPatch(current.draft, current.saveDir, current.settings);
    if (error) {
      setSaveError(error);
      return false;
    }
    if (Object.keys(patch).length === 0) {
      setSaveError("");
      return true;
    }
    const patchKey = JSON.stringify(patch);
    if (lastSentRef.current === patchKey) return true;
    lastSentRef.current = patchKey;
    const promise = (async () => {
      try {
        await onPatch(patch);
        setSaveError("");
        return true;
      } catch (failure) {
        lastSentRef.current = "";
        setSaveError(failure instanceof Error ? failure.message : "设置保存失败");
        return false;
      }
    })();
    inFlightRef.current = promise;
    try {
      return await promise;
    } finally {
      inFlightRef.current = null;
    }
  }, [onPatch]);
  flushRef.current = flush;

  // Debounced auto-save of ordinary preferences; Key uses its own save action.
  useEffect(() => {
    if (!open || !draft || !settings || readOnly) return undefined;
    clearDebounce();
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null;
      void flushRef.current();
    }, 450);
    return () => clearDebounce();
  }, [open, draft, saveDir, settings, readOnly]);

  // Flush a pending edit when the dialog closes or the component unmounts
  // (covers backdrop/Escape/parent-driven close in addition to the button).
  useEffect(() => {
    if (!open) return undefined;
    return () => {
      void flushRef.current();
    };
  }, [open]);

  /** Close path: commit first; on failure keep the dialog open with the error. */
  const requestClose = useCallback(async () => {
    if (closingRef.current) return;
    closingRef.current = true;
    try {
      const ok = await flushRef.current();
      if (ok) onClose();
    } finally {
      closingRef.current = false;
    }
  }, [onClose]);

  /** Authorization switches are independent; auto-translate requires auth. */
  const saveKey = async () => {
    if (!keyInput.trim()) return true;
    setSavingKey(true);
    try {
      // Key must be stored against the committed service/Base URL: flush any
      // pending service edit first, otherwise the credential could land on the
      // previous target (and disappear from settings.hasKey).
      const flushed = await flushRef.current();
      if (!flushed) return false;
      const ok = await onSaveKey(keyInput.trim());
      if (ok) {
        setKeyInput("");
        setSaveError("");
      }
      return ok;
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "保存 Key 失败");
      return false;
    } finally {
      setSavingKey(false);
    }
  };

  useEffect(() => { setSaved(false); }, [draft, saveDir, keyInput]);

  const saveSettings = async () => {
    setSavingSettings(true);
    try {
      if (!await flushRef.current()) return;
      if (keyInput.trim() && !await saveKey()) return;
      setSaved(true);
    } finally {
      setSavingSettings(false);
    }
  };

  if (!settings || !draft) {
    return (
      <Dialog open={open} title="设置" onClose={() => void requestClose()} testId="settings-dialog" width={560}>
        <p className="dialog__note">设置尚未加载。</p>
      </Dialog>
    );
  }

  return (
    <Dialog
      open={open}
      title="设置"
      onClose={() => void requestClose()}
      testId="settings-dialog"
      width={660}
      className="settings-dialog"
      closeTestId="settings-dismiss"
      footer={
        <>
          {saveError ? <span className="dialog__error">{saveError}</span> : null}
          <Button variant="quiet" size="sm" data-testid="settings-close" onClick={() => void requestClose()}>
            关闭
          </Button>
          <Button variant="primary" size="sm" data-testid="settings-save"
            disabled={readOnly || savingSettings || savingKey} onClick={() => void saveSettings()}>
            {savingSettings ? "保存中…" : saved ? "已保存" : "保存"}
          </Button>
        </>
      }
    >
      {readOnly ? <p className="dialog__warn">资料库处于只读保护，设置无法保存。</p> : null}

      <div className="settings-content settings-content--form">
        <div className="settings-form">
          <section className="settings-section" aria-labelledby="settings-service-title">
            <h3 className="settings-section__title" id="settings-service-title">
              翻译服务
            </h3>
            <div className="settings-fields">
              <Field label="服务接口">
                <Select
                  label="服务接口"
                  options={SERVICE_OPTIONS}
                  value={draft.service === "DeepSeek" ? "DeepSeek" : "OpenAI 兼容"}
                  disabled={readOnly}
                  onValueChange={(value) => update("service", value)}
                />
              </Field>
              <Field label="模型名称">
                <Input
                  value={draft.model}
                  disabled={readOnly}
                  invalid={!draft.model.trim()}
                  spellCheck={false}
                  data-testid="settings-model"
                  onChange={(event) => update("model", event.target.value)}
                />
              </Field>
              <Field label="API Base URL">
                <Input
                  value={draft.baseUrl}
                  disabled={readOnly}
                  invalid={!isHttpUrl(draft.baseUrl)}
                  spellCheck={false}
                  data-testid="settings-base-url"
                  onChange={(event) => update("baseUrl", event.target.value)}
                />
              </Field>
              <Field label="API Key" hint={hasKey ? "已保存（留空保留）" : "尚未保存"}>
                <div className="key-row">
                  <Input
                    type="password"
                    value={keyInput}
                    disabled={readOnly}
                    placeholder={hasKey ? "输入新 Key 可覆盖" : "输入 API Key"}
                    spellCheck={false}
                    autoComplete="off"
                    data-testid="settings-key"
                    onChange={(event) => setKeyInput(event.target.value)}
                  />
                  <Button
                    size="sm"
                    variant="default"
                    disabled={readOnly || savingKey || keyInput.trim().length === 0}
                    data-testid="settings-save-key"
                    onClick={() => void saveKey()}
                  >
                    {savingKey ? "保存中…" : "保存 Key"}
                  </Button>
                </div>
              </Field>
              <Field label="源语言">
                <Select
                  label="源语言"
                  options={LANG_IN_OPTIONS}
                  value={draft.langIn}
                  disabled={readOnly}
                  onValueChange={(value) => update("langIn", value)}
                />
              </Field>
              <Field label="目标语言">
                <Select
                  label="目标语言"
                  options={LANG_OUT_OPTIONS}
                  value={draft.langOut}
                  disabled={readOnly}
                  onValueChange={(value) => update("langOut", value)}
                />
              </Field>
              <div className="settings-switches">
                <Checkbox
                  label="允许向此服务发送翻译请求（授权）"
                  checked={draft.authorized !== false}
                  disabled={readOnly}
                  data-testid="settings-authorized"
                  onCheckedChange={(checked: boolean) => update("authorized", checked)}
                />
              </div>
            </div>
          </section>

          <section className="settings-section" aria-labelledby="settings-reading-title">
            <h3 className="settings-section__title" id="settings-reading-title">
              阅读
            </h3>
            <div className="settings-fields">
              <Field label="滚轮滚动速度（1–10）">
                <Input
                  type="number"
                  min={1}
                  max={10}
                  value={draft.scrollSpeed}
                  disabled={readOnly}
                  invalid={!intInRange(draft.scrollSpeed, 1, 10)}
                  onChange={(event) => update("scrollSpeed", Number(event.target.value))}
                />
              </Field>
              <Field label="历史排序">
                <Select
                  label="历史排序"
                  options={[
                    { value: "date", label: "导入日期（新到旧）" },
                    { value: "name", label: "文献名称" },
                  ]}
                  value={draft.sortOrder === "name" ? "name" : "date"}
                  disabled={readOnly}
                  onValueChange={(value) => update("sortOrder", value === "name" ? "name" : "date")}
                />
              </Field>
            </div>
          </section>

          <section className="settings-section" aria-labelledby="settings-output-title">
            <h3 className="settings-section__title" id="settings-output-title">
              输出
            </h3>
            <div className="settings-fields">
              <Field label="译文保存目录" hint="留空使用默认目录；已有译文保持原位置。">
                <div className="dir-row">
                  <Input
                    value={saveDir}
                    disabled={readOnly}
                    placeholder="默认目录"
                    spellCheck={false}
                    data-testid="settings-save-dir"
                    onChange={(event) => setSaveDir(event.target.value)}
                  />
                  {onPickDirectory ? (
                    <Button
                      size="sm"
                      variant="default"
                      disabled={readOnly || pickingDirectory}
                      data-testid="settings-save-dir-browse"
                      onClick={() => {
                        void (async () => {
                          setPickingDirectory(true);
                          try {
                            const picked = await onPickDirectory();
                            if (picked) setSaveDir(picked);
                          } catch (error) {
                            setSaveError(error instanceof Error ? error.message : "选择目录失败");
                          } finally {
                            setPickingDirectory(false);
                          }
                        })();
                      }}
                    >
                      {pickingDirectory ? "选择中…" : "浏览…"}
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="quiet"
                    disabled={readOnly || saveDir.trim().length === 0}
                    data-testid="settings-save-dir-default"
                    onClick={() => setSaveDir("")}
                  >
                    恢复默认
                  </Button>
                </div>
              </Field>
            </div>
          </section>

          <section className="settings-section settings-section--advanced" aria-labelledby="settings-advanced-title">
            <button
              type="button"
              className="settings-advanced__toggle"
              aria-expanded={advancedOpen}
              aria-controls="settings-advanced-content"
              data-testid="settings-advanced-toggle"
              onClick={() => setAdvancedOpen((value) => !value)}
            >
              <h3 className="settings-section__title" id="settings-advanced-title">
                高级参数
              </h3>
              <IconChevronRight
                size={14}
                className={`settings-advanced__chevron${advancedOpen ? " settings-advanced__chevron--open" : ""}`}
              />
            </button>
            {advancedOpen ? (
              <div className="settings-fields settings-advanced__content" id="settings-advanced-content" data-testid="settings-advanced-content">
                <Field label="并发请求数">
                  <Input
                    type="number"
                    min={1}
                    max={64}
                    value={draft.concurrency}
                    disabled={readOnly}
                    invalid={!intInRange(draft.concurrency, 1, 600)}
                    onChange={(event) => update("concurrency", Number(event.target.value))}
                  />
                </Field>
                <Field label="QPS 上限">
                  <Input
                    type="number"
                    min={1}
                    max={100}
                    value={draft.qps}
                    disabled={readOnly}
                    invalid={!intInRange(draft.qps, 1, 600)}
                    onChange={(event) => update("qps", Number(event.target.value))}
                  />
                </Field>
                <Field label="超时（秒）">
                  <Input
                    type="number"
                    min={1}
                    max={600}
                    value={draft.timeout}
                    disabled={readOnly}
                    invalid={!intInRange(draft.timeout, 1, 600)}
                    onChange={(event) => update("timeout", Number(event.target.value))}
                  />
                </Field>
              </div>
            ) : null}
          </section>
        </div>
      </div>
    </Dialog>
  );
}
