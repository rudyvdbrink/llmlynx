"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import AppShell from "@/components/AppShell";
import { CheckIcon, PencilIcon, SkillsIcon, SlashIcon, TrashIcon } from "@/components/icons";
import form from "@/components/Form.module.css";
import ModelPicker from "@/components/sidebar/ModelPicker";
import { useConversationList } from "@/hooks/useConversationList";
import { DEFAULT_SELECTION } from "@/lib/selection";
import { MAX_SKILL_BODY, MAX_SKILL_COMMAND, MAX_SKILL_DESCRIPTION, MAX_SKILL_NAME } from "@/lib/skills";
import type { SessionUser, SkillDetail, SkillSummary } from "@/lib/types";
import chatStyles from "../chat/Chat.module.css";
import styles from "../agents/Agents.module.css";

// How long the check mark stays after saving
const SAVED_MS = 1500;

// In the skill picker: a new skill rather than one of the user's
const NEW_SKILL = "";
// With more skills than this, the picker can be searched
const SEARCH_FROM = 8;

/** Sends a skill to the API. Returns what it answers; throws with what went wrong. */
async function changeSkill(url: string, method: "POST" | "PATCH" | "DELETE", body?: object) {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !Array.isArray(data?.skills)) throw new Error(data?.message || `Request failed (${res.status})`);
  return data as { skill?: SkillDetail; skills: SkillSummary[] };
}

/**
 * The skills page: the user writes skills here, instructions for a kind of
 * task, and chooses on the agents page which agents have them. `backHref` is
 * the way back to the agents page.
 */
export default function SkillsClient({
  initialUser,
  initialSelection,
  initialSkills,
  initialSkillId,
  backHref,
}: {
  initialUser: SessionUser;
  initialSelection: string | null;
  initialSkills: SkillSummary[];
  // The skill to open, such as when the user edits one from the agents page
  initialSkillId: string | null;
  backHref: string;
}) {
  const router = useRouter();

  // Sidebar state (auth ensured by server)
  const conversationList = useConversationList();
  const [sidebarSelection, setSidebarSelection] = useState(initialSelection ?? DEFAULT_SELECTION);
  const goToChat = () => router.push("/chat");
  const openInChat = (id: string) => router.push(`/chat?conversation=${encodeURIComponent(id)}`);

  const [skills, setSkills] = useState(initialSkills);
  const [pickerOpen, setPickerOpen] = useState(false);
  // Set while editing a saved skill; null while writing a new one
  const [skillId, setSkillId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState("");

  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The check mark after saving goes away by itself
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), SAVED_MS);
    return () => clearTimeout(timer);
  }, [saved]);

  function show(skill: SkillDetail | null) {
    setSkillId(skill?.id ?? null);
    setName(skill?.name ?? "");
    setCommand(skill?.command ?? "");
    setDescription(skill?.description ?? "");
    setBody(skill?.body ?? "");
  }

  async function onPick(id: string) {
    setError(null);
    setSaved(false);
    if (id === NEW_SKILL) return show(null);
    try {
      const res = await fetch(`/api/skills/${encodeURIComponent(id)}`);
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.skill) throw new Error(data?.message || "Failed to load the skill");
      show(data.skill);
    } catch (err) {
      setError((err as Error)?.message || "Failed to load the skill");
    }
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the address is the external system this follows
    if (initialSkillId) void onPick(initialSkillId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the page opens
  }, []);

  async function onSave() {
    setError(null);
    setSaved(false);
    if (!name.trim()) return setError("Please enter a name.");
    if (!body.trim()) return setError("Please write the instructions.");
    setSaving(true);
    try {
      const fields = { name, command, description, body };
      const data = skillId
        ? await changeSkill(`/api/skills/${encodeURIComponent(skillId)}`, "PATCH", fields)
        : await changeSkill("/api/skills", "POST", fields);
      setSkills(data.skills);
      if (data.skill) show(data.skill);
      setSaved(true);
    } catch (err) {
      setError((err as Error)?.message || "Save failed.");
    } finally {
      setSaving(false);
    }
  }

  async function onDelete() {
    if (!skillId) return;
    setError(null);
    setSaved(false);
    if (!window.confirm(`Delete the skill "${name.trim()}"? This cannot be undone. Agents that have it no longer will.`)) return;
    setSaving(true);
    try {
      const data = await changeSkill(`/api/skills/${encodeURIComponent(skillId)}`, "DELETE");
      setSkills(data.skills);
      show(null);
    } catch (err) {
      setError((err as Error)?.message || "Delete failed.");
    } finally {
      setSaving(false);
    }
  }

  const editing = !!skillId;

  return (
    <AppShell
      sidebar={{
        user: initialUser,
        model: sidebarSelection,
        onChangeModel: setSidebarSelection,
        modelDisabled: false,
        conversationList,
        activeConversationId: null,
        onNewConversation: goToChat,
        onOpenConversation: openInChat,
        agentsHref: backHref,
      }}
    >
      <div className={`${chatStyles.chatArea} ${styles.agentsArea}`}>
        <section className={styles.headerRow}>
          <ModelPicker
            look="field"
            icon={<SkillsIcon />}
            label="Skill"
            items={[
              { value: NEW_SKILL, label: "New skill" },
              ...skills.map((s) => ({ value: s.id, label: s.name, detail: s.command ? `/${s.command}` : undefined })),
            ]}
            value={skillId ?? NEW_SKILL}
            valueLabel={skills.find((s) => s.id === skillId)?.name ?? "New skill"}
            open={pickerOpen}
            onOpenChange={setPickerOpen}
            onPick={onPick}
            searchPlaceholder={skills.length > SEARCH_FROM ? "Search skills…" : undefined}
            disabled={saving}
          />

          <span className={form.withIcon} title="Name">
            <PencilIcon />
            <input
              className={form.input}
              type="text"
              aria-label="Name"
              placeholder="Name"
              value={name}
              maxLength={MAX_SKILL_NAME}
              onChange={(e) => setName(e.target.value)}
              disabled={saving}
            />
          </span>

          <span className={form.withIcon} title="Slash command">
            <SlashIcon />
            <input
              className={`${form.input} ${form.mono}`}
              type="text"
              aria-label="Slash command"
              placeholder="Slash command (optional)"
              value={command}
              maxLength={MAX_SKILL_COMMAND + 1}
              onChange={(e) => setCommand(e.target.value)}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              disabled={saving}
            />
          </span>

          <div className={styles.actionsBlock}>
            {saved && (
              <span className={styles.savedMark} role="status" aria-label="Skill saved">
                <CheckIcon size={18} />
              </span>
            )}
            {editing && (
              <button
                type="button"
                className={`${form.button} ${form.quiet} ${form.danger} ${form.icon}`}
                onClick={onDelete}
                disabled={saving}
                title="Delete this skill"
                aria-label="Delete this skill"
              >
                <TrashIcon />
              </button>
            )}
            <button
              type="button"
              className={`${form.button} ${form.primary}`}
              onClick={onSave}
              disabled={saving}
              title={editing ? "Update this skill" : "Create a new skill"}
            >
              {saving ? (editing ? "Updating..." : "Saving...") : editing ? "Update" : "Save skill"}
            </button>
          </div>
        </section>
        {/* Always takes room, so that an error does not move the page */}
        <p className={`${styles.modelNotice} ${styles.modelNoticeError}`} role={error ? "status" : undefined}>
          {error}
        </p>

        <section className={styles.section}>
          <label className={form.label} htmlFor="skill-description">
            Description
          </label>
          <textarea
            id="skill-description"
            className={form.textarea}
            rows={3}
            placeholder="When should an agent use this skill?"
            value={description}
            maxLength={MAX_SKILL_DESCRIPTION}
            onChange={(e) => setDescription(e.target.value)}
            disabled={saving}
          />
        </section>

        <section className={styles.section}>
          <label className={form.label} htmlFor="skill-text">
            Instructions
          </label>
          <textarea
            id="skill-text"
            className={form.textarea}
            rows={16}
            placeholder="What should the agent do?"
            value={body}
            maxLength={MAX_SKILL_BODY}
            onChange={(e) => setBody(e.target.value)}
            disabled={saving}
          />
        </section>
      </div>
    </AppShell>
  );
}
