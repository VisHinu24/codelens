/** Tiny fetch wrapper: JSON in and out, API errors as `ApiError` with the server's message. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}) {
  const res = await fetch(`/api${path}`, {
    method: init.method ?? 'GET',
    headers: init.body === undefined ? {} : { 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
  // The session ended (expired, signed out elsewhere): back to sign-in, then here again.
  if (res.status === 401 && !path.startsWith('/auth/') && window.location.pathname !== '/sign-in') {
    const back = window.location.pathname + window.location.search;
    window.location.assign(`/sign-in?next=${encodeURIComponent(back)}`);
  }
  if (!res.ok)
    throw new ApiError(
      res.status,
      data.error ?? 'error',
      data.message ?? `Request failed (${res.status})`,
    );
  return data as T;
}

/** Multipart POST with upload progress, which `fetch` can't report. */
export function apiUpload<T>(path: string, form: FormData, onProgress: (share: number) => void) {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api${path}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onerror = () => reject(new ApiError(0, 'network', 'Could not reach the server'));
    xhr.onload = () => {
      let data: { error?: string; message?: string } = {};
      try {
        data = JSON.parse(xhr.responseText) as typeof data;
      } catch {
        // A proxy error page isn't JSON; the status below still explains it.
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data as T);
      else
        reject(
          new ApiError(
            xhr.status,
            data.error ?? 'error',
            data.message ?? `Upload failed (${xhr.status})`,
          ),
        );
    };
    xhr.send(form);
  });
}
