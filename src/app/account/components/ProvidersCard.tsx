"use client";

import { useState } from "react";
import { CheckIcon, CloudIcon, HouseIcon, ResetIcon, TrashIcon } from "@/components/icons";
import form from "@/components/Form.module.css";
import styles from "../Account.module.css";
import StatusLine, { type Status } from "./StatusLine";
import { notifyProvidersChanged } from "@/hooks/useModelCatalog";
import { PROVIDER_LABELS, type KeyProviderId, type ProviderId, type ProviderSettings } from "@/lib/providers";

const KEY_PAGES: Record<KeyProviderId, { url: string; text: string }> = {
  openai: { url: "https://platform.openai.com/api-keys", text: "platform.openai.com/api-keys" },
  openrouter: { url: "https://openrouter.ai/settings/keys", text: "openrouter.ai/settings/keys" },
};

// Saves (PUT) or removes (DELETE) a provider setting. Returns the updated
// settings, or throws with the server's message.
async function updateProvider(provider: ProviderId, method: "PUT" | "DELETE", body?: object) {
  const res = await fetch(`/api/providers/${provider}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.settings) throw new Error(data?.message || `Request failed (${res.status})`);
  return data.settings as ProviderSettings;
}

// Lists the provider's models, to check that the saved address or key works.
async function checkProvider(provider: ProviderId, done: string): Promise<Status> {
  try {
    const res = await fetch(`/api/providers/${provider}/models`);
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.message || `status ${res.status}`);
    const count = Array.isArray(data?.models) ? data.models.length : 0;
    return { kind: "success", msg: `${done} ${count} model${count === 1 ? "" : "s"} available.` };
  } catch (err) {
    return { kind: "warning", msg: `${done} Loading the model list failed: ${(err as Error).message}` };
  }
}

/** Runs a settings change with a busy flag and a status line. */
function useProviderAction(onSaved: (settings: ProviderSettings) => void) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);

  async function run(change: () => Promise<ProviderSettings>, report: () => Promise<Status> | Status) {
    setBusy(true);
    setStatus(null);
    try {
      onSaved(await change());
      setStatus(await report());
      return true;
    } catch (err) {
      setStatus({ kind: "error", msg: (err as Error).message || "Request failed" });
      return false;
    } finally {
      setBusy(false);
    }
  }

  return { busy, status, run };
}

export default function ProvidersCard({ initialSettings }: { initialSettings: ProviderSettings }) {
  const [settings, setSettings] = useState(initialSettings);

  function onSaved(next: ProviderSettings) {
    setSettings(next);
    notifyProvidersChanged(); // the sidebar's model picker reloads its lists
  }

  return (
    <section className={styles.group} aria-label="Model providers">
      <OllamaSetting settings={settings.ollama} onSaved={onSaved} />
      <ApiKeySetting provider="openai" keyHint={settings.openai.keyHint} onSaved={onSaved} />
      <ApiKeySetting provider="openrouter" keyHint={settings.openrouter.keyHint} onSaved={onSaved} />
    </section>
  );
}

function OllamaSetting({
  settings,
  onSaved,
}: {
  settings: ProviderSettings["ollama"];
  onSaved: (settings: ProviderSettings) => void;
}) {
  const [address, setAddress] = useState(settings.custom ? settings.baseUrl : "");
  const { busy, status, run } = useProviderAction((next) => {
    onSaved(next);
    setAddress(next.ollama.custom ? next.ollama.baseUrl : "");
  });

  function save(e: React.FormEvent) {
    e.preventDefault();
    run(
      () => updateProvider("ollama", "PUT", { baseUrl: address }),
      () => checkProvider("ollama", "Saved.")
    );
  }

  function resetToDefault() {
    run(
      () => updateProvider("ollama", "DELETE"),
      () => checkProvider("ollama", "Using the default server.")
    );
  }

  return (
    <div className={styles.row}>
      <h2 className={styles.rowName}>
        <HouseIcon />
        {PROVIDER_LABELS.ollama}
      </h2>
      <div className={styles.fields}>
        <form className={styles.inline} onSubmit={save}>
          <input
            className={form.input}
            type="text"
            inputMode="url"
            aria-label="Ollama server address"
            title="The address of your Ollama server, such as 192.168.1.20 or http://localhost:11434"
            placeholder={settings.baseUrl}
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
          />
          {settings.custom && (
            <button
              type="button"
              className={`${form.button} ${form.quiet} ${form.icon}`}
              onClick={resetToDefault}
              disabled={busy}
              title="Use the default server"
              aria-label="Use the default server"
            >
              <ResetIcon />
            </button>
          )}
          <button type="submit" className={form.button} disabled={busy || !address.trim()}>
            Save
          </button>
        </form>
        <StatusLine status={status} />
      </div>
    </div>
  );
}

function ApiKeySetting({
  provider,
  keyHint,
  onSaved,
}: {
  provider: KeyProviderId;
  keyHint: string | null;
  onSaved: (settings: ProviderSettings) => void;
}) {
  const label = PROVIDER_LABELS[provider];
  const keyPage = KEY_PAGES[provider];
  const [apiKey, setApiKey] = useState("");
  const { busy, status, run } = useProviderAction(onSaved);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const saved = await run(
      () => updateProvider(provider, "PUT", { apiKey }),
      () => checkProvider(provider, "Key saved.")
    );
    if (saved) setApiKey("");
  }

  function remove() {
    if (!window.confirm(`Remove your ${label} API key? Its models will no longer be available.`)) return;
    run(
      () => updateProvider(provider, "DELETE"),
      () => ({ kind: "success", msg: "Key removed." })
    );
  }

  return (
    <div className={styles.row}>
      <h2 className={styles.rowName}>
        <CloudIcon />
        {label}
        {keyHint && (
          <span className={styles.keySaved} title={`Key saved (${keyHint})`}>
            <CheckIcon />
          </span>
        )}
      </h2>
      <div className={styles.fields}>
        <form className={styles.inline} onSubmit={save}>
          <input
            className={form.input}
            type="password"
            aria-label={`${label} API key`}
            title="Stored encrypted, and not shown again after saving"
            placeholder={keyHint ? "Add new key" : "Paste your API key"}
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            // Not the user's own password: browsers fill that in here with "off"
            autoComplete="new-password"
            spellCheck={false}
            disabled={busy}
          />
          {keyHint && (
            <button
              type="button"
              className={`${form.button} ${form.quiet} ${form.danger} ${form.icon}`}
              onClick={remove}
              disabled={busy}
              title={`Remove your ${label} key`}
              aria-label={`Remove your ${label} key`}
            >
              <TrashIcon />
            </button>
          )}
          <button type="submit" className={form.button} disabled={busy || !apiKey.trim()}>
            Save
          </button>
        </form>
        {/* The result of the last action takes the place of the link, so it does not move the page */}
        {status ? (
          <StatusLine status={status} />
        ) : (
          !keyHint && (
            <p className={styles.help}>
              <a href={keyPage.url} target="_blank" rel="noreferrer">
                Get a key at {keyPage.text}
              </a>
            </p>
          )
        )}
      </div>
    </div>
  );
}
