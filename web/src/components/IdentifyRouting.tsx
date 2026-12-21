import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiSend } from "../lib/api.js";
import { useMutation } from "../lib/useMutation.js";
import { Alert, Badge, Button, Modal, SelectField, type Tone } from "./ui.js";
import { Icon } from "./Icon.js";

export type ArrService = "radarr" | "sonarr" | "lidarr";

export interface IdCandidate {
  service: ArrService;
  selectionId: string;
  title: string;
  year?: number;
  poster?: string;
  alreadyAdded: boolean;
}

export interface Identification {
  release: string;
  source: "arr-parse" | "gemini" | "none";
  service: ArrService | null;
  title?: string;
  year?: number;
  seasonNumber?: number;
  libraryId: number | null;
  libraryTitle?: string;
  candidates: IdCandidate[];
  confidence: number;
  detail: string;
}

const SEPARATOR = String.fromCharCode(31);

const SERVICE_LABEL: Record<ArrService, string> = { radarr: "Radarr", sonarr: "Sonarr", lidarr: "Lidarr" };

export function useIdentities(titles: string[], enabled: boolean) {
  const [map, setMap] = useState<Record<string, Identification>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seen = useRef(new Set<string>());

  const key = useMemo(() => titles.join(SEPARATOR), [titles]);

  useEffect(() => {
    if (!enabled) return;
    const wanted = [...new Set(titles)].filter((t) => t && !seen.current.has(t));
    if (!wanted.length) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    const batch = wanted.slice(0, 30);
    batch.forEach((t) => seen.current.add(t));
    apiSend<{ results: Identification[] }>("/api/identify/batch", "POST", { releases: batch })
      .then((res) => {
        if (cancelled) return;
        setMap((prev) => {
          const next = { ...prev };
          for (const r of res.results) next[r.release] = r;
          return next;
        });
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        batch.forEach((t) => seen.current.delete(t));
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled]);

  const reset = useCallback(() => { seen.current.clear(); setMap({}); }, []);
  return { map, loading, error, reset };
}

function toneOf(id: Identification): Tone {
  if (id.source === "none") return "neutral";
  if (id.libraryId != null) return "ok";
  return id.source === "gemini" ? "warn" : "info";
}

export function IdentityBadge({ id, onRoute }: { id?: Identification; onRoute: () => void }) {
  if (!id) return <span className="xs dim">identifying…</span>;

  if (id.source === "none") {
    return <span className="xs dim" title={id.detail}>not identified</span>;
  }

  const service = id.service ? SERVICE_LABEL[id.service] : "?";
  const name = id.libraryTitle ?? id.title ?? "";
  const inLibrary = id.libraryId != null;

  return (
    <span className="identity-row xs">
      <Badge tone={toneOf(id)} title={id.detail}>
        {id.source === "gemini" ? "Gemini" : service}
      </Badge>
      <span className="dim">→</span>
      <span className="id-title" title={id.detail}>
        {name}{id.year ? ` (${id.year})` : ""}
        {id.seasonNumber != null ? ` · S${String(id.seasonNumber).padStart(2, "0")}` : ""}
      </span>
      {inLibrary
        ? <Badge tone="ok">in library</Badge>
        : id.source === "gemini"
          ? <Badge tone={id.confidence >= 0.7 ? "warn" : "err"}>{Math.round(id.confidence * 100)}% sure</Badge>
          : null}
      <button type="button" className="linklike xs" onClick={onRoute}>
        Send to {service}
      </button>
    </span>
  );
}

export interface RouteRequest {
  id: Identification;
  grab: (service: ArrService) => Promise<void>;
}

export function RouteDialog({ req, onClose }: { req: RouteRequest; onClose: () => void }) {
  const { id } = req;
  const [selectionId, setSelectionId] = useState(id.candidates[0]?.selectionId ?? "");
  const [done, setDone] = useState(false);

  const service = id.service;
  const chosen = id.candidates.find((c) => c.selectionId === selectionId);

  const prepare = useMutation((body: unknown) =>
    apiSend<{ ok: true; id: number; title: string; rootFolderPath: string }>("/api/acquire/prepare", "POST", body));
  const grab = useMutation((s: ArrService) => req.grab(s));

  async function run() {
    if (!service) return;
    if (id.libraryId == null) {
      const term = `${id.title ?? ""}${id.year ? ` ${id.year}` : ""}`.trim();
      const r = await prepare.run({ service, term, selectionId });
      if (!r.ok) return;
    }
    const g = await grab.run(service);
    if (g.ok) setDone(true);
  }

  const busy = prepare.pending || grab.pending;
  const canRun = !!service && (id.libraryId != null || !!selectionId);

  return (
    <Modal
      title="Send this to an *arr"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{done ? "Close" : "Cancel"}</Button>
          {!done && (
            <Button variant="primary" icon="send" pending={busy} disabled={!canRun} onClick={() => void run()}>
              {id.libraryId != null ? `Grab into ${SERVICE_LABEL[service!]}` : `Add and grab`}
            </Button>
          )}
        </>
      }
    >
      <div className="stack">
        <div>
          <div className="small muted">Release</div>
          <div className="mono small break">{id.release}</div>
        </div>

        {id.source === "gemini" && (
          <Alert tone="warn" title="Identified by Gemini, not by an *arr">
            No *arr parser could read this name, so a language model proposed one.
            It reported <strong>{Math.round(id.confidence * 100)}% confidence</strong>. Check the match below
            before sending — if it is wrong, the *arr will rename the download to
            match the wrong title.
          </Alert>
        )}

        {id.libraryId != null ? (
          <Alert tone="ok" title="Already in the library">
            {SERVICE_LABEL[service!]} matched this release to <strong>{id.libraryTitle}</strong> with its own
            parser — the same one it uses to import. It will adopt the download and file it.
          </Alert>
        ) : id.candidates.length ? (
          <SelectField
            label="Which one is it?"
            hint="TorHQ adds this to the *arr, then grabs the torrent so the *arr imports and files it."
            value={selectionId}
            onChange={(e) => setSelectionId(e.target.value)}
          >
            {id.candidates.map((c) => (
              <option key={c.selectionId} value={c.selectionId}>
                {c.title}{c.year ? ` (${c.year})` : ""}{c.alreadyAdded ? " — already in library" : ""}
              </option>
            ))}
          </SelectField>
        ) : (
          <Alert tone="err" title="Nothing to add">
            {SERVICE_LABEL[service!] ?? "The *arr"} returned no matching title for this, so it cannot be
            added and therefore cannot be imported. Grab it to <code>torhq-manual</code> instead and sort it
            yourself.
          </Alert>
        )}

        {chosen && !chosen.alreadyAdded && id.libraryId == null && (
          <div className="small muted">
            <Icon name="info" size={12} /> It will be added monitored, with no automatic search, and the
            grabbed torrent will be what fills it.
          </div>
        )}

        {prepare.error && <Alert tone="err" title="Could not add it">{prepare.error}</Alert>}
        {grab.error && <Alert tone="err" title="Grab failed">{grab.error}</Alert>}
        {done && (
          <Alert tone="ok" title="Sent">
            {SERVICE_LABEL[service!]} has it. Watch the transfer on Downloads and the import on Queue.
          </Alert>
        )}
      </div>
    </Modal>
  );
}
