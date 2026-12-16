const csrfToken = document.querySelector('meta[name="csrf-token"]').content;
const target = document.querySelector('meta[name="embed-target"]').content;
const originOutput = document.querySelector("#requesting-origin");
const authorizeButton = document.querySelector("#authorize");
const status = document.querySelector("#status");

let requester = null;
let requesterOrigin = null;

function normalizedHttpOrigin(value) {
  if (!value || value === "null") return null;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.origin !== value) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

window.addEventListener("message", (event) => {
  if (event.source !== window.opener ||
      event.data?.type !== "long-run-embed-request") {
    return;
  }
  const origin = normalizedHttpOrigin(event.origin);
  if (!origin) {
    status.textContent = "The requesting application does not have a usable HTTP origin.";
    return;
  }
  requester = event.source;
  requesterOrigin = origin;
  originOutput.textContent = origin;
  authorizeButton.disabled = false;
});

authorizeButton.addEventListener("click", async () => {
  if (!requester || !requesterOrigin) return;
  authorizeButton.disabled = true;
  status.textContent = "Authorizing...";
  try {
    const response = await fetch("/tmux/api/embed-authorizations", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Long-Run-Csrf": csrfToken,
      },
      body: JSON.stringify({ origin: requesterOrigin, target }),
    });
    const result = await response.json();
    if (!response.ok) {
      throw new Error(result.error || "Embedding authorization failed.");
    }
    requester.postMessage({
      type: "long-run-embed-authorized",
      url: new URL(result.url, window.location.origin).href,
      expiresAt: result.expiresAt,
    }, requesterOrigin);
    status.textContent = "Embedding authorized. This window can be closed.";
    window.close();
  } catch (error) {
    status.textContent = error.message;
    authorizeButton.disabled = false;
  }
});

if (window.opener) {
  window.opener.postMessage({ type: "long-run-embed-ready" }, "*");
} else {
  status.textContent = "Open this page from the application that will embed the terminal.";
}
