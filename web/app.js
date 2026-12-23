const messages = document.querySelector("#messages");
const chatForm = document.querySelector("#chat-form");
const messageInput = document.querySelector("#message");
const cartItems = document.querySelector("#cart-items");
const cartCount = document.querySelector("#cart-count");
const cartTotal = document.querySelector("#cart-total");
const confirmation = document.querySelector("#confirmation");
const confirmationNote = document.querySelector("#confirmation-note");
const trace = document.querySelector("#trace");
const profileDialog = document.querySelector("#profile-dialog");
let token = localStorage.getItem("twiggy-token");
let profile = null;
let awaitingConfirmation = false;

function request(path, options = {}) {
  return fetch(path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
  }).then(async response => {
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || "Something went wrong");
    return body;
  });
}

function addMessage(text, kind) {
  const node = document.createElement("div");
  node.className = `message ${kind}`;
  node.textContent = text;
  messages.append(node);
  node.scrollIntoView({ block: "nearest", behavior: "smooth" });
  return node;
}

function addTrace(item) {
  if (trace.querySelector("p")) trace.querySelector("p").remove();
  const row = document.createElement("div");
  row.className = "trace-item";
  const name = document.createElement("strong");
  name.textContent = item.tool;
  const status = document.createElement("span");
  status.textContent = ` · ${item.status}`;
  row.append(name, status);
  trace.append(row);
}

function renderCart(cart = { items: [], total: 0 }) {
  cartItems.replaceChildren();
  cartCount.textContent = String((cart.items || []).reduce((n, item) => n + item.quantity, 0));
  if (!cart.items?.length) {
    cartItems.className = "cart-items empty-state";
    cartItems.textContent = "Your cart is waiting for something delicious.";
    cartTotal.classList.add("hidden");
    confirmation.classList.add("hidden");
    return;
  }
  cartItems.className = "cart-items";
  for (const item of cart.items) {
    const row = document.createElement("div");
    row.className = "cart-row";
    const detail = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = item.name;
    const sub = document.createElement("small");
    sub.textContent = `${item.quantity} × ₹${item.price}`;
    detail.append(name, sub);
    const total = document.createElement("span");
    total.textContent = `₹${item.line_total}`;
    row.append(detail, total);
    cartItems.append(row);
  }
  cartTotal.classList.remove("hidden");
  cartTotal.querySelector("strong").textContent = `₹${cart.total}`;
}

function showConfirmation(cart, note) {
  if (!cart?.items?.length) {
    confirmation.classList.add("hidden");
    return;
  }
  awaitingConfirmation = true;
  confirmationNote.textContent = note || "Review your cart. Reply “yes” in chat when you want Genie to place this order.";
  confirmation.classList.remove("hidden");
}

async function loadProfile() {
  profile = await request("/api/profile");
  document.querySelector("#profile-label").textContent = `${profile.diet} · ${profile.city}`;
  const form = document.querySelector("#profile-form");
  form.elements.diet.value = profile.diet;
  form.elements.allergens.value = profile.allergens.join(", ");
  form.elements.city.value = profile.city;
  form.elements.budget.value = profile.budget;
  form.elements.address.value = profile.address || "";
}

async function refreshCart() {
  renderCart(await request("/api/cart"));
}

async function followOrder(orderId) {
  const statusMessage = addMessage(`Following order ${orderId}: waiting for status…`, "genie");
  try {
    const response = await fetch(`/api/orders/${encodeURIComponent(orderId)}/stream`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      const body = await response.json();
      throw new Error(body.error || "Could not follow this order");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop();
      for (const block of blocks) {
        const event = block.match(/^event: (.+)$/m)?.[1];
        const data = block.match(/^data: (.+)$/m)?.[1];
        if (!event || !data) continue;
        const payload = JSON.parse(data);
        if (event === "status") {
          statusMessage.textContent = `Order ${orderId}: ${payload.status.replaceAll("_", " ")}`;
          statusMessage.scrollIntoView({ block: "nearest", behavior: "smooth" });
        } else if (event === "error") {
          throw new Error(payload.error || "Order tracking failed");
        }
      }
    }
  } catch (error) {
    statusMessage.textContent = `Order tracking: ${error.message}`;
  }
}

async function ensureToken() {
  if (!token) {
    const data = await request("/api/eval/token", {
      method: "POST",
      body: JSON.stringify({ diet: "veg", allergens: ["peanuts"], city: "Bengaluru", budget: 500 }),
    });
    token = data.token;
    localStorage.setItem("twiggy-token", token);
  }
  try {
    await loadProfile();
  } catch {
    localStorage.removeItem("twiggy-token");
    token = null;
    return ensureToken();
  }
  await refreshCart();
  addMessage("Hi, I’m Genie. Tell me what you’re craving, and I’ll check it against your profile before adding anything.", "genie");
}

async function sendChat(message) {
  const userNode = addMessage(message, "user");
  const replyNode = addMessage("", "genie");
  const send = document.querySelector("#send");
  send.disabled = true;
  try {
    const response = await fetch("/api/genie/chat/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ message }),
    });
    if (!response.ok) {
      const body = await response.json();
      throw new Error(body.error || "Genie could not process that request");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let result = null;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop();
      for (const block of blocks) {
        const event = block.match(/^event: (.+)$/m)?.[1];
        const data = block.match(/^data: (.+)$/m)?.[1];
        if (!event || !data) continue;
        const payload = JSON.parse(data);
        if (event === "tool") addTrace(payload);
        if (event === "token") {
          replyNode.textContent += payload.text;
          replyNode.scrollIntoView({ block: "nearest", behavior: "smooth" });
        }
        if (event === "error") {
          replyNode.textContent = payload.error || "Genie could not process that request";
          replyNode.classList.add("error");
        }
        if (event === "done") result = payload;
      }
    }
    if (result) {
      renderCart(result.cart);
      if (result.awaiting_confirmation) {
        const note = result.cart.total > 2000
          ? "This cart is above ₹2,000. Genie will ask for an additional explicit confirmation."
          : undefined;
        showConfirmation(result.cart, note);
      } else {
        awaitingConfirmation = false;
        confirmation.classList.add("hidden");
      }
      if (result.order?.order_id) followOrder(result.order.order_id);
    }
  } catch (error) {
    replyNode.textContent = error.message;
    replyNode.classList.add("error");
  } finally {
    send.disabled = false;
    messageInput.focus();
  }
}

chatForm.addEventListener("submit", event => {
  event.preventDefault();
  const text = messageInput.value.trim();
  if (!text) return;
  messageInput.value = "";
  sendChat(text);
});

document.querySelector("#confirm-order").addEventListener("click", () => {
  if (awaitingConfirmation) sendChat("yes");
});

document.querySelector("#profile-toggle").addEventListener("click", () => profileDialog.showModal());
document.querySelector("#profile-form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    profile = await request("/api/profile", {
      method: "PUT",
      body: JSON.stringify({
        diet: form.elements.diet.value,
        allergens: form.elements.allergens.value.split(",").map(value => value.trim()).filter(Boolean),
        city: form.elements.city.value.trim(),
        budget: Number(form.elements.budget.value),
        address: form.elements.address.value.trim(),
      }),
    });
    profileDialog.close();
    await loadProfile();
    await refreshCart();
    addMessage("Your profile is updated. I’ll apply these preferences to future suggestions.", "genie");
  } catch (error) {
    alert(error.message);
  }
});

async function accountAction(path) {
  const form = document.querySelector("#account-form");
  try {
    const data = await request(path, {
      method: "POST",
      body: JSON.stringify({ email: form.elements.email.value, password: form.elements.password.value }),
    });
    token = data.token;
    localStorage.setItem("twiggy-token", token);
    document.querySelector("#logout").classList.remove("hidden");
    await loadProfile();
    await refreshCart();
    addMessage(path.endsWith("signup") ? "Your account is ready." : "You’re signed in.", "genie");
  } catch (error) {
    alert(error.message);
  }
}

document.querySelector("#signup").addEventListener("click", () => accountAction("/api/auth/signup"));
document.querySelector("#login").addEventListener("click", () => accountAction("/api/auth/login"));
document.querySelector("#logout").addEventListener("click", () => {
  localStorage.removeItem("twiggy-token");
  token = null;
  location.reload();
});

ensureToken().catch(error => addMessage(error.message, "genie"));
