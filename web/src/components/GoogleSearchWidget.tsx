import { useEffect, useRef, useState } from "react";
import { Alert } from "./ui.js";

interface CseElement {
  execute(query: string): void;
}
interface CseApi {
  render(opts: { div: HTMLElement; tag: string; gname: string; attributes?: Record<string, unknown> }): void;
  getElement(gname: string): CseElement | undefined;
}
declare global {
  interface Window {
    __gcse?: { parsetags?: string; callback?: () => void };
    google?: { search?: { cse?: { element?: CseApi } } };
  }
}

const GNAME = "torhq-web";
let loadPromise: Promise<void> | null = null;
let loadedCx: string | null = null;
let container: HTMLDivElement | null = null;

function loadCse(cx: string): Promise<void> {
  if (loadPromise) return loadPromise;
  loadedCx = cx;
  const script = document.createElement("script");
  loadPromise = new Promise<void>((resolve, reject) => {
    window.__gcse = { parsetags: "explicit", callback: resolve };
    script.async = true;
    script.src = `https://cse.google.com/cse.js?cx=${encodeURIComponent(cx)}`;
    script.onerror = () => reject(new Error(
      "Could not load Google's search widget from cse.google.com — check the network, " +
      "and whether an ad blocker or DNS filter is blocking it.",
    ));
    document.head.appendChild(script);
  }).catch((err: unknown) => {
    loadPromise = null;
    loadedCx = null;
    script.remove();
    throw err;
  });
  return loadPromise;
}

export function GoogleSearchWidget({ cx, query }: { cx: string; query: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const wrongCx = loadedCx !== null && loadedCx !== cx;

  useEffect(() => {
    if (wrongCx) return;
    let cancelled = false;
    loadCse(cx)
      .then(() => {
        if (cancelled || !host.current) return;
        const cse = window.google?.search?.cse?.element;
        if (!cse) throw new Error("Google's search widget loaded but did not initialise.");
        if (!container) {
          container = document.createElement("div");
          cse.render({
            div: container,
            tag: "searchresults-only",
            gname: GNAME,
            attributes: { enableHistory: "false" },
          });
        }
        host.current.appendChild(container);
        setReady(true);
      })
      .catch((e: unknown) => { if (!cancelled) setError((e as Error).message); });
    return () => { cancelled = true; };
  }, [cx, wrongCx]);

  useEffect(() => {
    if (!ready || !query.trim()) return;
    window.google?.search?.cse?.element?.getElement(GNAME)?.execute(query);
  }, [ready, query]);

  if (wrongCx) {
    return (
      <Alert tone="warn" title="Reload to switch search engines">
        The search-engine id changed since this page loaded. Google's widget can only be loaded once per page,
        so reload TorHQ to use the new one.
      </Alert>
    );
  }
  if (error) return <Alert tone="err" title="Google widget unavailable">{error}</Alert>;

  return (
    <>
      {!ready && <p className="small muted">Loading Google's search widget…</p>}
      {}
      <div className="gcse-host" ref={host} />
    </>
  );
}
