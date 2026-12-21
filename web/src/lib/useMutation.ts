import { useCallback, useEffect, useRef, useState } from "react";
import { apiSend, errorMessage } from "./api.js";
import { invalidate } from "./usePolled.js";

export type MutationResult<R> = { ok: true; data: R } | { ok: false; error: string };

export interface Mutation<A extends unknown[], R> {
  run: (...args: A) => Promise<MutationResult<R>>;
  pending: boolean;
  error: string | null;
  data: R | null;
  reset: () => void;
}

export interface MutationOptions {
  invalidates?: string[];
}

export function useMutation<A extends unknown[], R>(
  fn: (...args: A) => Promise<R>,
  options: MutationOptions = {},
): Mutation<A, R> {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<R | null>(null);

  const fnRef = useRef(fn);
  fnRef.current = fn;
  const optRef = useRef(options);
  optRef.current = options;
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const run = useCallback(async (...args: A): Promise<MutationResult<R>> => {
    setPending(true);
    setError(null);
    try {
      const result = await fnRef.current(...args);
      const paths = optRef.current.invalidates;
      if (paths?.length) await invalidate(...paths);
      if (alive.current) { setData(result); setPending(false); }
      return { ok: true, data: result };
    } catch (e) {
      const message = errorMessage(e);
      if (alive.current) { setError(message); setPending(false); }
      return { ok: false, error: message };
    }
  }, []);

  const reset = useCallback(() => { setError(null); setData(null); }, []);

  return { run, pending, error, data, reset };
}

export function usePost<B = unknown, R = unknown>(
  path: string,
  options: MutationOptions = {},
): Mutation<[B?], R> {
  return useMutation<[B?], R>((body?: B) => apiSend<R>(path, "POST", body), options);
}
