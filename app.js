import { finalizeEvent, generateSecretKey, getPublicKey } from "https://esm.sh/nostr-tools@2.10.4/pure?bundle";
import { bytesToHex, hexToBytes } from "https://esm.sh/@noble/hashes@1.7.1/utils?bundle";
import { toCanvas } from "https://esm.sh/qrcode@1.5.4?bundle";

const KIND_JOB_REQUEST = 5662;
const KIND_JOB_RESPONSE = 6000;
const KIND_WORKER_ANNOUNCEMENT = 30000;
const WORKER_ANNOUNCEMENT_D_TAG = "worker-capabilities";
const CLIENT_SECRET_KEY = "famulus-client-secret-key";
const LEGACY_CLIENT_SECRET_KEY = "mercenary-client-secret-key";
const DEFAULT_RELAYS = [
  "wss://relay.damus.io",
  "wss://nos.lol",
  "wss://relay.primal.net",
  "wss://relay.nostr.net",
];

const els = {
  form: document.querySelector("#jobForm"),
  youtubeUrl: document.querySelector("#youtubeUrl"),
  workerPubkey: document.querySelector("#workerPubkey"),
  workerPubkeys: document.querySelector("#workerPubkeys"),
  workerList: document.querySelector("#workerList"),
  workerEmptyState: document.querySelector("#workerEmptyState"),
  refreshWorkersButton: document.querySelector("#refreshWorkersButton"),
  durationSeconds: document.querySelector("#durationSeconds"),
  blossomServer: document.querySelector("#blossomServer"),
  relayUrls: document.querySelector("#relayUrls"),
  submitButton: document.querySelector("#submitButton"),
  connectionState: document.querySelector("#connectionState"),
  requestId: document.querySelector("#requestId"),
  publishedCount: document.querySelector("#publishedCount"),
  invoiceCount: document.querySelector("#invoiceCount"),
  workerCount: document.querySelector("#workerCount"),
  emptyState: document.querySelector("#emptyState"),
  invoiceList: document.querySelector("#invoiceList"),
  invoiceTemplate: document.querySelector("#invoiceTemplate"),
  clearButton: document.querySelector("#clearButton"),
};

let activeRelaySet = null;
let activeRequestId = null;
let discoveryRelaySet = null;
const seenResponses = new Set();
const seenInvoiceKeys = new Set();
const discoveredWorkers = new Map();

els.relayUrls.value = DEFAULT_RELAYS.join("\n");
els.clearButton.addEventListener("click", clearResults);
els.refreshWorkersButton.addEventListener("click", restartWorkerDiscovery);
els.form.addEventListener("submit", submitJob);
els.workerPubkey.addEventListener("input", renderDiscoveredWorkers);
els.relayUrls.addEventListener("change", restartWorkerDiscovery);
startWorkerDiscovery();

async function submitJob(event) {
  event.preventDefault();
  clearResults();
  setBusy(true);

  try {
    const relays = relayUrls();
    const jobEvent = signJobEvent({
      url: normalizedUrl(els.youtubeUrl.value),
      workerPubkey: normalizedPubkey(els.workerPubkey.value),
      format: new FormData(els.form).get("format"),
      durationSeconds: els.durationSeconds.value.trim(),
      blossomServer: els.blossomServer.value.trim(),
    });

    activeRequestId = jobEvent.id;
    els.requestId.value = shortId(jobEvent.id);
    setConnection("Connecting", "live");

    activeRelaySet = new RelaySet(relays, {
      onOpen: () => {
        activeRelaySet.subscribeForResponses(jobEvent.created_at - 30);
        activeRelaySet.publish(jobEvent);
      },
      onPublished: (count) => {
        els.publishedCount.value = String(count);
        if (count > 0) setConnection(`Published to ${count}`, "live");
      },
      onResponse: handleWorkerResponse,
      onRelayState: ({ connected, total, published }) => {
        if (published === 0 && connected > 0) setConnection(`Connected ${connected}/${total}`, "live");
      },
      onAllFailed: () => {
        setConnection("All relays failed", "error");
        setBusy(false);
      },
    });

    activeRelaySet.connect();
  } catch (error) {
    setConnection(error.message || "Invalid request", "error");
    setBusy(false);
  }
}

function signJobEvent({ url, workerPubkey, format, durationSeconds, blossomServer }) {
  const tags = [
    ["i", url],
    ["p", workerPubkey],
  ];
  if (format === "audio") tags.push(["param", "format=audio"]);
  if (durationSeconds) tags.push(["duration", String(Number.parseInt(durationSeconds, 10))]);
  if (blossomServer) tags.push(["blossom", normalizedUrl(blossomServer)]);

  return finalizeEvent(
    {
      kind: KIND_JOB_REQUEST,
      created_at: Math.floor(Date.now() / 1000),
      tags,
      content: "",
    },
    hexToBytes(getOrCreateSecretKeyHex()),
  );
}

function handleWorkerResponse(event, relayUrl) {
  if (!activeRequestId || seenResponses.has(event.id)) return;
  if (event.kind !== KIND_JOB_RESPONSE) return;
  if (!hasTag(event, "request", activeRequestId)) return;
  seenResponses.add(event.id);

  const payload = parseContent(event.content);
  const status = payload.status || tagValue(event, "status") || "RESPONSE";
  if (status === "WAITING_FOR_PAYMENT" && payload.invoice) {
    const invoiceKey = `${event.pubkey}:${activeRequestId}`;
    if (seenInvoiceKeys.has(invoiceKey)) return;
    seenInvoiceKeys.add(invoiceKey);
    renderInvoice({
      invoice: payload.invoice,
      amountMsat: payload.amount_msat,
      workerPubkey: event.pubkey,
      relayUrl,
      status,
    });
    setConnection("Invoice received", "live");
  } else if (status === "FAILED" || status === "REJECTED") {
    setConnection(status, "error");
    renderResult({ status, payload, workerPubkey: event.pubkey, relayUrl });
  } else if (status === "COMPLETE") {
    setConnection("Complete", "live");
    renderResult({ status, payload, workerPubkey: event.pubkey, relayUrl });
  } else {
    setConnection(status, "live");
  }
}

async function renderInvoice({ invoice, amountMsat, workerPubkey, relayUrl, status }) {
  els.emptyState.hidden = true;
  const card = els.invoiceTemplate.content.firstElementChild.cloneNode(true);
  card.querySelector('[data-role="status"]').textContent = status;
  card.querySelector('[data-role="amount"]').textContent = amountMsat ? `${formatSats(amountMsat)} sats` : "";
  card.querySelector('[data-role="worker"]').textContent = `${shortId(workerPubkey)} @ ${relayHost(relayUrl)}`;
  card.querySelector('[data-role="invoice"]').value = invoice;

  const canvas = card.querySelector('[data-role="qr"]');
  await toCanvas(canvas, `lightning:${invoice}`, {
    errorCorrectionLevel: "M",
    margin: 2,
    width: 220,
    color: {
      dark: "#111411",
      light: "#ffffff",
    },
  });

  card.querySelector('[data-role="copy"]').addEventListener("click", async () => {
    await navigator.clipboard.writeText(invoice);
  });

  els.invoiceList.prepend(card);
  els.invoiceCount.value = String(els.invoiceList.children.length);
  setBusy(false);
}

function renderResult({ status, payload, workerPubkey, relayUrl }) {
  els.emptyState.hidden = true;
  const card = document.createElement("article");
  card.className = "invoice-card";

  const meta = document.createElement("div");
  meta.className = "invoice-meta";
  meta.innerHTML = `
    <div>
      <strong>${escapeHtml(status)}</strong>
      <span>${escapeHtml(payload.error || payload.reason || payload.url || "")}</span>
    </div>
    <small>${escapeHtml(shortId(workerPubkey))} @ ${escapeHtml(relayHost(relayUrl))}</small>
  `;
  card.append(meta);

  if (payload.url) {
    const link = document.createElement("a");
    link.className = "copy-button";
    link.href = payload.url;
    link.target = "_blank";
    link.rel = "noreferrer";
    link.textContent = "Open result";
    card.append(link);
  }

  els.invoiceList.prepend(card);
  setBusy(false);
}

function startWorkerDiscovery() {
  try {
    discoveryRelaySet?.close();
    discoveryRelaySet = new WorkerDiscovery(relayUrls(), handleWorkerAnnouncement);
    discoveryRelaySet.connect();
  } catch {
    // Keep the form usable: the user can still paste a worker pubkey manually.
  }
}

function restartWorkerDiscovery() {
  discoveredWorkers.clear();
  renderDiscoveredWorkers();
  startWorkerDiscovery();
}

function handleWorkerAnnouncement(event, relayUrl) {
  if (event.kind !== KIND_WORKER_ANNOUNCEMENT) return;
  if (!hasTag(event, "d", WORKER_ANNOUNCEMENT_D_TAG)) return;

  const payload = parseContent(event.content);
  const tagCapabilities = splitCsvTag(tagValue(event, "capabilities"));
  const contentCapabilities = stringArray(payload.capabilities);
  const authenticatedPlatforms = stringArray(payload.authenticated_platforms);
  const existing = discoveredWorkers.get(event.pubkey) || {
    relays: new Set(),
    capabilities: new Set(),
    authenticatedPlatforms: new Set(),
    lastSeen: 0,
  };
  existing.relays.add(relayHost(relayUrl));
  for (const capability of [...tagCapabilities, ...contentCapabilities]) existing.capabilities.add(capability);
  for (const platform of authenticatedPlatforms) existing.authenticatedPlatforms.add(platform);
  existing.lastSeen = Math.max(existing.lastSeen, Number(event.created_at || 0));
  discoveredWorkers.set(event.pubkey, existing);

  if (!els.workerPubkey.value.trim()) {
    els.workerPubkey.value = event.pubkey;
  }
  renderDiscoveredWorkers();
}

function renderDiscoveredWorkers() {
  const workers = [...discoveredWorkers.entries()].sort((left, right) => {
    const relayDelta = right[1].relays.size - left[1].relays.size;
    if (relayDelta !== 0) return relayDelta;
    return right[1].lastSeen - left[1].lastSeen;
  });

  els.workerPubkeys.replaceChildren(
    ...workers.map(([pubkey, worker]) => {
      const option = document.createElement("option");
      option.value = pubkey;
      option.label = `${shortId(pubkey)} @ ${[...worker.relays].join(", ")}`;
      return option;
    }),
  );

  els.workerList.replaceChildren();
  els.workerEmptyState.hidden = workers.length > 0;
  els.workerCount.value = String(discoveredWorkers.size);

  for (const [pubkey, worker] of workers) {
    els.workerList.append(createWorkerCard(pubkey, worker));
  }
}

function createWorkerCard(pubkey, worker) {
  const card = document.createElement("button");
  card.type = "button";
  card.className = "worker-card";
  card.classList.toggle("selected", normalizedWorkerInput() === pubkey);
  card.addEventListener("click", () => {
    els.workerPubkey.value = pubkey;
    renderDiscoveredWorkers();
  });

  const top = document.createElement("div");
  top.className = "worker-card-top";

  const identity = document.createElement("div");
  const label = document.createElement("strong");
  label.textContent = shortId(pubkey);
  const relayCount = document.createElement("small");
  relayCount.textContent = `${worker.relays.size} ${worker.relays.size === 1 ? "relay" : "relays"}`;
  identity.append(label, relayCount);

  const state = document.createElement("span");
  state.className = "worker-state";
  state.textContent = normalizedWorkerInput() === pubkey ? "Selected" : "Available";
  top.append(identity, state);

  const capabilities = document.createElement("div");
  capabilities.className = "worker-tags";
  for (const capability of displayTags(worker)) {
    const chip = document.createElement("span");
    chip.className = "worker-chip";
    chip.textContent = capability;
    capabilities.append(chip);
  }

  const relays = document.createElement("div");
  relays.className = "worker-relays";
  relays.textContent = [...worker.relays].join(", ");

  card.append(top, capabilities, relays);
  return card;
}

function displayTags(worker) {
  const capabilities = [...worker.capabilities].slice(0, 4);
  const platforms = [...worker.authenticatedPlatforms].slice(0, 2).map((platform) => `auth:${platform}`);
  const tags = [...capabilities, ...platforms];
  return tags.length > 0 ? tags : ["ready"];
}

class WorkerDiscovery {
  constructor(relays, onWorker) {
    this.relays = relays;
    this.onWorker = onWorker;
    this.sockets = new Map();
  }

  connect() {
    this.close();
    for (const relayUrl of this.relays) {
      const socket = new WebSocket(relayUrl);
      socket.addEventListener("open", () => {
        socket.send(JSON.stringify([
          "REQ",
          `famulus-workers-${Date.now()}`,
          { kinds: [KIND_WORKER_ANNOUNCEMENT], "#d": [WORKER_ANNOUNCEMENT_D_TAG], limit: 100 },
        ]));
      });
      socket.addEventListener("message", (message) => this.handleMessage(relayUrl, message.data));
      this.sockets.set(relayUrl, socket);
    }
  }

  close() {
    for (const socket of this.sockets.values()) socket.close(1000, "refresh discovery");
    this.sockets.clear();
  }

  handleMessage(relayUrl, raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (Array.isArray(message) && message[0] === "EVENT" && message[2]) {
      this.onWorker(message[2], relayUrl);
    }
  }
}

class RelaySet {
  constructor(relays, callbacks) {
    this.relays = relays;
    this.callbacks = callbacks;
    this.sockets = new Map();
    this.connectedRelays = new Set();
    this.failedRelays = new Set();
    this.publishedRelays = new Set();
    this.publishAttempts = 0;
    this.responseSince = null;
    this.jobEvent = null;
    this.stopped = false;
    this.reportedAllFailed = false;
  }

  connect() {
    this.close();
    this.stopped = false;
    for (const relayUrl of this.relays) {
      const socket = new WebSocket(relayUrl);
      socket.addEventListener("open", () => {
        this.connectedRelays.add(relayUrl);
        this.callbacks.onOpen(relayUrl);
        this.reportRelayState();
      });
      socket.addEventListener("message", (message) => this.handleMessage(relayUrl, message.data));
      socket.addEventListener("error", () => this.markRelayFailed(relayUrl));
      socket.addEventListener("close", () => {
        if (!this.connectedRelays.has(relayUrl) && !this.publishedRelays.has(relayUrl)) {
          this.markRelayFailed(relayUrl);
        }
      });
      this.sockets.set(relayUrl, socket);
    }
  }

  subscribeForResponses(since) {
    this.responseSince = since;
    const subscription = JSON.stringify(["REQ", `famulus-client-${Date.now()}`, { kinds: [KIND_JOB_RESPONSE], since }]);
    this.sendToOpenSockets(subscription);
  }

  publish(event) {
    this.jobEvent = event;
    this.publishToOpenSockets();
  }

  close() {
    this.stopped = true;
    for (const socket of this.sockets.values()) socket.close(1000, "new request");
    this.sockets.clear();
    this.connectedRelays.clear();
    this.failedRelays.clear();
    this.publishedRelays.clear();
    this.publishAttempts = 0;
    this.responseSince = null;
    this.jobEvent = null;
    this.reportedAllFailed = false;
  }

  sendToOpenSockets(message) {
    let sent = 0;
    for (const socket of this.sockets.values()) {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(message);
        sent += 1;
      }
    }
    return sent;
  }

  publishToOpenSockets() {
    if (!this.jobEvent) return;
    const message = JSON.stringify(["EVENT", this.jobEvent]);
    for (const [relayUrl, socket] of this.sockets.entries()) {
      if (socket.readyState === WebSocket.OPEN && !this.publishedRelays.has(relayUrl)) {
        socket.send(message);
        this.publishedRelays.add(relayUrl);
        this.publishAttempts += 1;
      }
    }
    this.callbacks.onPublished(this.publishAttempts);
    this.reportRelayState();
  }

  markRelayFailed(relayUrl) {
    if (this.stopped) return;
    this.failedRelays.add(relayUrl);
    this.reportRelayState();
    if (!this.reportedAllFailed && this.failedRelays.size === this.relays.length && this.publishedRelays.size === 0) {
      this.reportedAllFailed = true;
      this.callbacks.onAllFailed();
    }
  }

  reportRelayState() {
    this.callbacks.onRelayState({
      connected: this.connectedRelays.size,
      failed: this.failedRelays.size,
      published: this.publishedRelays.size,
      total: this.relays.length,
    });
  }

  handleMessage(relayUrl, raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (Array.isArray(message) && message[0] === "EVENT" && message[2]) {
      this.callbacks.onResponse(message[2], relayUrl);
    }
  }
}

function clearResults() {
  activeRelaySet?.close();
  activeRelaySet = null;
  activeRequestId = null;
  seenResponses.clear();
  seenInvoiceKeys.clear();
  els.requestId.value = "-";
  els.publishedCount.value = "0";
  els.invoiceCount.value = "0";
  els.invoiceList.replaceChildren();
  els.emptyState.hidden = false;
  setConnection("Idle");
  setBusy(false);
}

function getOrCreateSecretKeyHex() {
  const existing = localStorage.getItem(CLIENT_SECRET_KEY) || localStorage.getItem(LEGACY_CLIENT_SECRET_KEY);
  if (existing?.match(/^[0-9a-f]{64}$/)) {
    localStorage.setItem(CLIENT_SECRET_KEY, existing);
    localStorage.setItem("famulus-client-public-key", getPublicKey(hexToBytes(existing)));
    return existing;
  }

  const secretKeyHex = bytesToHex(generateSecretKey());
  localStorage.setItem(CLIENT_SECRET_KEY, secretKeyHex);
  localStorage.setItem("famulus-client-public-key", getPublicKey(hexToBytes(secretKeyHex)));
  return secretKeyHex;
}

function relayUrls() {
  const urls = els.relayUrls.value
    .split(/\s+/)
    .map((value) => value.trim())
    .filter(Boolean)
    .map(normalizedRelayUrl);
  if (urls.length === 0) throw new Error("Add at least one relay");
  return [...new Set(urls)];
}

function normalizedRelayUrl(value) {
  const url = new URL(value);
  if (!["ws:", "wss:"].includes(url.protocol)) throw new Error("Relays must use ws:// or wss://");
  return url.href;
}

function normalizedPubkey(value) {
  const pubkey = value.trim().toLowerCase();
  if (!pubkey.match(/^[0-9a-f]{64}$/)) {
    throw new Error("Worker pubkey must be 64 hex characters");
  }
  return pubkey;
}

function normalizedUrl(value) {
  const url = new URL(value.trim());
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("URL must use http:// or https://");
  return url.href;
}

function hasTag(event, name, value) {
  return Array.isArray(event.tags) && event.tags.some((tag) => tag[0] === name && tag[1] === value);
}

function tagValue(event, name) {
  return event.tags?.find((tag) => tag[0] === name)?.[1];
}

function parseContent(content) {
  try {
    return JSON.parse(content || "{}");
  } catch {
    return {};
  }
}

function normalizedWorkerInput() {
  return els.workerPubkey.value.trim().toLowerCase();
}

function stringArray(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item).trim()).filter(Boolean);
}

function splitCsvTag(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function setConnection(text, mode = "") {
  els.connectionState.textContent = text;
  els.connectionState.classList.toggle("live", mode === "live");
  els.connectionState.classList.toggle("error", mode === "error");
}

function setBusy(isBusy) {
  els.submitButton.disabled = isBusy;
}

function shortId(value) {
  if (!value) return "-";
  return `${value.slice(0, 10)}...${value.slice(-6)}`;
}

function relayHost(value) {
  try {
    return new URL(value).host;
  } catch {
    return value;
  }
}

function formatSats(amountMsat) {
  return new Intl.NumberFormat().format(Math.ceil(Number(amountMsat) / 1000));
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
