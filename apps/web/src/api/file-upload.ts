export function fileUploadTransport(file: File, signal: AbortSignal, progress: (percent: number) => void): import("./client").FetchFn {
  return (url, init) => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open(init?.method ?? "POST", String(url));
    xhr.withCredentials = init?.credentials === "include";
    new Headers(init?.headers).forEach((value, name) => xhr.setRequestHeader(name, value));
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) progress(Math.round(event.loaded / event.total * 100));
    };
    xhr.onload = () => {
      try { resolve(new Response(xhr.responseText || null, { status: xhr.status })); }
      catch (error) { reject(error); }
    };
    xhr.onerror = xhr.ontimeout = () => reject(new Error("Upload connection failed."));
    xhr.onabort = () => reject(signal.reason ?? new DOMException("Upload cancelled.", "AbortError"));
    xhr.onloadend = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    xhr.send(file);
  });
}
