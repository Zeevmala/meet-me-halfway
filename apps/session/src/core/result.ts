/** A fallible outcome as a value. Nothing in `core/` throws for bad input. */
export type Result<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

/** Wrap a success. */
export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

/** Wrap a failure. */
export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}
