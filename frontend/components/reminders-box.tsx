"use client";

import { useAuth } from "@clerk/nextjs";
import { useCallback, useEffect, useState } from "react";

type Reminder = {
  id: string;
  note: string;
  remindAt: string;
  snoozedUntil: string | null;
};

const BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

function formatWhen(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function RemindersDue() {
  const { isSignedIn, getToken } = useAuth();
  const [due, setDue] = useState<Reminder | null>(null);

  const authHeaders = useCallback(async () => {
    const token = await getToken({ template: "backend" });
    return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  }, [getToken]);

  const loadDue = useCallback(async () => {
    if (!isSignedIn) return;
    try {
      const res = await fetch(`${BASE_URL}/api/reminders/due`, { headers: await authHeaders() });
      if (!res.ok) return;
      const data = (await res.json()) as { reminders?: Reminder[] };
      setDue(data.reminders?.[0] ?? null);
    } catch {
      /* ignore */
    }
  }, [authHeaders, isSignedIn]);

  useEffect(() => {
    void loadDue();
    const id = window.setInterval(() => void loadDue(), 60_000);
    const onFocus = () => void loadDue();
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(id);
      window.removeEventListener("focus", onFocus);
    };
  }, [loadDue]);

  const dismiss = async (id: string) => {
    await fetch(`${BASE_URL}/api/reminders/${id}/dismiss`, {
      method: "POST",
      headers: await authHeaders(),
    });
    setDue((current) => (current?.id === id ? null : current));
    void loadDue();
  };

  const snooze = async (id: string) => {
    await fetch(`${BASE_URL}/api/reminders/${id}/snooze`, {
      method: "POST",
      headers: await authHeaders(),
    });
    setDue(null);
  };

  if (!due) return null;

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-md rounded-xl border border-amber-500/40 bg-[var(--surface)] p-4 shadow-xl">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300">
              Reminder
            </p>
            <p className="mt-2 text-sm text-[var(--foreground)]">{due.note}</p>
            <p className="mt-1 text-xs text-[var(--muted-foreground)]">{formatWhen(due.remindAt)}</p>
          </div>
          <button
            type="button"
            onClick={() => void dismiss(due.id)}
            className="cursor-pointer rounded p-1 text-[var(--muted-foreground)] hover:bg-[var(--foreground)]/10"
            aria-label="Close reminder"
          >
            ×
          </button>
        </div>
        <div className="mt-4 flex justify-end">
          <button
            type="button"
            onClick={() => void snooze(due.id)}
            className="cursor-pointer rounded-lg border border-[var(--surface-border)] px-3 py-2 text-sm text-[var(--foreground)]"
          >
            Snooze 1 hour
          </button>
        </div>
      </div>
    </div>
  );
}

export function RemindersBox() {
  const { isSignedIn, getToken } = useAuth();
  const [createOpen, setCreateOpen] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const [items, setItems] = useState<Reminder[]>([]);
  const [note, setNote] = useState("");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const authHeaders = useCallback(async () => {
    const token = await getToken({ template: "backend" });
    return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  }, [getToken]);

  const loadList = useCallback(async () => {
    const res = await fetch(`${BASE_URL}/api/reminders`, { headers: await authHeaders() });
    if (!res.ok) return;
    const data = (await res.json()) as { reminders?: Reminder[] };
    setItems(data.reminders ?? []);
  }, [authHeaders]);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const remindAt = new Date(`${date}T${time}`);
      if (Number.isNaN(remindAt.getTime())) {
        setError("Pick a date and time");
        return;
      }
      const res = await fetch(`${BASE_URL}/api/reminders`, {
        method: "POST",
        headers: await authHeaders(),
        body: JSON.stringify({ note, remindAt: remindAt.toISOString() }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(body.message ?? "Could not save");
      }
      setCreateOpen(false);
      setNote("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save");
    } finally {
      setBusy(false);
    }
  };

  if (!isSignedIn) return null;

  return (
    <>
      <div className="inline-flex h-8 shrink-0 overflow-hidden rounded-lg border border-[var(--surface-border)] text-xs font-medium">
        <button
          type="button"
          onClick={() => {
            const next = new Date(Date.now() + 60 * 60 * 1000);
            setDate(next.toISOString().slice(0, 10));
            setTime(next.toTimeString().slice(0, 5));
            setError(null);
            setCreateOpen(true);
          }}
          className="cursor-pointer bg-[var(--background)] px-2.5 text-[var(--foreground)] hover:bg-[var(--foreground)]/5"
        >
          Reminders
        </button>
        <button
          type="button"
          onClick={() => {
            setListOpen(true);
            void loadList();
          }}
          className="cursor-pointer border-l border-[var(--surface-border)] bg-[var(--background)] px-2 text-[var(--muted-foreground)] hover:bg-[var(--foreground)]/5 hover:text-[var(--foreground)]"
        >
          View
        </button>
      </div>

      {createOpen && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-xl border border-[var(--surface-border)] bg-[var(--surface)] p-4 shadow-xl">
            <h2 className="text-base font-semibold text-[var(--foreground)]">Reminder</h2>
            <label className="mt-3 block text-xs text-[var(--muted-foreground)]">
              Date
              <input
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="mt-1 w-full rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)]"
              />
            </label>
            <label className="mt-3 block text-xs text-[var(--muted-foreground)]">
              Time
              <input
                type="time"
                value={time}
                onChange={(e) => setTime(e.target.value)}
                className="mt-1 w-full rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)]"
              />
            </label>
            <label className="mt-3 block text-xs text-[var(--muted-foreground)]">
              Note
              <textarea
                value={note}
                onChange={(e) => setNote(e.target.value)}
                rows={3}
                className="mt-1 w-full rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)]"
              />
            </label>
            {error ? <p className="mt-2 text-xs text-red-500">{error}</p> : null}
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="cursor-pointer rounded-lg border border-[var(--surface-border)] px-3 py-2 text-sm text-[var(--foreground)]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void save()}
                className="cursor-pointer rounded-lg bg-sb-accent px-3 py-2 text-sm font-medium text-black disabled:opacity-60"
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}

      {listOpen && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4">
          <div className="flex max-h-[70vh] w-full max-w-md flex-col rounded-xl border border-[var(--surface-border)] bg-[var(--surface)] p-4 shadow-xl">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-[var(--foreground)]">Reminders</h2>
              <button
                type="button"
                onClick={() => setListOpen(false)}
                className="cursor-pointer rounded p-1 text-[var(--muted-foreground)] hover:bg-[var(--foreground)]/10"
                aria-label="Close"
              >
                ×
              </button>
            </div>
            <div className="mt-3 min-h-0 flex-1 space-y-2 overflow-auto">
              {items.length === 0 ? (
                <p className="text-sm text-[var(--muted-foreground)]">No reminders</p>
              ) : (
                items.map((item) => (
                  <div key={item.id} className="rounded-lg border border-[var(--surface-border)] px-3 py-2">
                    <p className="text-sm text-[var(--foreground)]">{item.note}</p>
                    <p className="mt-1 text-xs text-[var(--muted-foreground)]">
                      {formatWhen(item.snoozedUntil ?? item.remindAt)}
                    </p>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

    </>
  );
}
