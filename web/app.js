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
const groupInviteInput = document.querySelector("#group-invite");
let token = localStorage.getItem("twiggy-token");
let profile = null;
let awaitingConfirmation = false;
let group = null;
let groupConfirmation = null;
let groupHighValueApproved = false;
let recognition = null;
let listening = false;
let groupPollTimer = null;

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
    const actions = document.createElement("div");
    actions.className = "group-item-actions";
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Remove";
    remove.addEventListener("click", async () => {
      try {
        await request(`/api/groups/${encodeURIComponent(group.id)}/items/${encodeURIComponent(item.dish_id)}`, {
          method: "DELETE",
        });
        await refreshGroup();
      } catch (error) {
        addMessage(error.message, "genie");
      }
    });
    actions.append(total, remove);
    row.append(detail, actions);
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

function renderSuggestions(result) {
  document.querySelector("#suggestion-title").textContent =
    `Ideas for ${result.time_of_day}`;
  document.querySelector("#weather-note").textContent = result.weather.message;
  const container = document.querySelector("#suggestions");
  container.replaceChildren();
  for (const suggestion of result.suggestions) {
    const card = document.createElement("article");
    card.className = "suggestion-card";
    const name = document.createElement("strong");
    name.textContent = suggestion.name;
    const detail = document.createElement("small");
    detail.textContent = `${suggestion.restaurant_name} · ₹${suggestion.price} · ~${suggestion.eta_minutes} min`;
    const actions = document.createElement("div");
    actions.className = "suggestion-actions";
    const ask = document.createElement("button");
    ask.type = "button";
    ask.textContent = "Ask Genie";
    ask.addEventListener("click", () => {
      messageInput.value = `I'd like ${suggestion.name}`;
      chatForm.requestSubmit();
    });
    actions.append(ask);
    if (group) {
      const add = document.createElement("button");
      add.type = "button";
      add.textContent = "Add to group";
      add.addEventListener("click", async () => {
        try {
          await request(`/api/groups/${encodeURIComponent(group.id)}/items`, {
            method: "POST",
            body: JSON.stringify({ dish_id: suggestion.dish_id, quantity: 1 }),
          });
          await refreshGroup();
        } catch (error) {
          addMessage(error.message, "genie");
        }
      });
      actions.append(add);
    }
    card.append(name, detail, actions);
    container.append(card);
  }
}

async function loadSuggestions() {
  try {
    latestSuggestions = await request("/api/suggestions");
    renderSuggestions(latestSuggestions);
  } catch (error) {
    document.querySelector("#weather-note").textContent = `Suggestions unavailable: ${error.message}`;
  }
}

function renderGroup(groupState) {
  group = groupState;
  document.querySelector("#group-controls").classList.add("hidden");
  document.querySelector("#group-active").classList.remove("hidden");
  document.querySelector("#group-name").textContent = group.name;
  document.querySelector("#group-members").textContent =
    `${group.member_count} member${group.member_count === 1 ? "" : "s"}`;
  const container = document.querySelector("#group-cart-items");
  container.replaceChildren();
  if (!group.items.length) {
    container.className = "group-cart-items empty-state";
    container.textContent = "No items yet. Add one of the suggestions above.";
  } else {
    container.className = "group-cart-items";
    for (const item of group.items) {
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
      container.append(row);
    }
  }
  const total = document.querySelector("#group-cart-total");
  total.textContent = `Shared total · ₹${group.total}`;
  total.classList.toggle("hidden", !group.items.length);
  const checkout = document.querySelector("#checkout-group");
  checkout.classList.toggle("hidden", !group.is_owner || !group.items.length);
  document.querySelector("#share-personal-cart").classList.remove("hidden");
  document.querySelector("#group-help").textContent =
    "Everyone adds safe picks to the shared cart. The owner reviews and places the order.";
  renderSuggestionsFromCurrent();
}

function renderSuggestionsFromCurrent() {
  if (latestSuggestions) renderSuggestions(latestSuggestions);
}

let latestSuggestions = null;
async function refreshGroup() {
  if (!group) return;
  try {
    const updated = await request(`/api/groups/${encodeURIComponent(group.id)}`);
    const previousCart = JSON.stringify(group.items || []);
    const updatedCart = JSON.stringify(updated.items || []);
    if (previousCart !== updatedCart && groupConfirmation) {
      groupConfirmation = null;
      groupHighValueApproved = false;
      document.querySelector("#group-confirm").classList.add("hidden");
    }
    renderGroup(updated);
  } catch (error) {
    if (groupPollTimer) clearInterval(groupPollTimer);
    groupPollTimer = null;
    localStorage.removeItem("twiggy-group-id");
    localStorage.removeItem("twiggy-group-invite");
    group = null;
    document.querySelector("#group-active").classList.add("hidden");
    document.querySelector("#group-controls").classList.remove("hidden");
    addMessage(`Group link is no longer active: ${error.message}`, "genie");
  }
}

async function activateGroup(groupState, inviteCode) {
  group = groupState;
  localStorage.setItem("twiggy-group-id", group.id);
  if (inviteCode) localStorage.setItem("twiggy-group-invite", inviteCode);
  const current = await request(`/api/groups/${encodeURIComponent(group.id)}`);
  renderGroup(current);
  if (groupPollTimer) clearInterval(groupPollTimer);
  groupPollTimer = setInterval(() => refreshGroup(), 2500);
  await loadSuggestions();
}

async function createGroup() {
  try {
    const created = await request("/api/groups", {
      method: "POST", body: JSON.stringify({ name: "Friends' order" }),
    });
    await activateGroup(created, created.invite_code);
    const link = new URL("/", location.origin);
    link.searchParams.set("group", created.invite_code);
    try {
      await navigator.clipboard.writeText(link.toString());
      addMessage("Group created. Invite link copied—share it with friends so they can add safe items.", "genie");
    } catch {
      addMessage(`Group created. Share this invite link with friends: ${link}`, "genie");
    }
  } catch (error) {
    addMessage(`Could not create group: ${error.message}`, "genie");
  }
}

async function joinGroup(inviteCode) {
  const code = inviteCode.trim();
  if (!code) return;
  try {
    const joined = await request("/api/groups/join", {
      method: "POST", body: JSON.stringify({ invite_code: code }),
    });
    await activateGroup(joined, code);
    addMessage(`Joined ${joined.name}. Pick a suggestion and add it to the shared cart.`, "genie");
    const url = new URL(location.href);
    url.searchParams.delete("group");
    history.replaceState({}, "", url);
  } catch (error) {
    addMessage(`Could not join group: ${error.message}`, "genie");
  }
}

async function loadSavedGroup() {
  const params = new URLSearchParams(location.search);
  const inviteCode = params.get("group");
  if (inviteCode) {
    await joinGroup(inviteCode);
    return;
  }
  const savedInvite = localStorage.getItem("twiggy-group-invite");
  const savedId = localStorage.getItem("twiggy-group-id");
  if (savedId && savedInvite) {
    try {
      await activateGroup({ id: savedId }, savedInvite);
    } catch {
      localStorage.removeItem("twiggy-group-id");
      localStorage.removeItem("twiggy-group-invite");
    }
  }
}

async function sharePersonalCart() {
  if (!group) return;
  try {
    const cart = await request("/api/cart");
    if (!cart.items.length) {
      addMessage("Your personal cart is empty. Ask Genie for a dish first.", "genie");
      return;
    }
    for (const item of cart.items) {
      await request(`/api/groups/${encodeURIComponent(group.id)}/items`, {
        method: "POST",
        body: JSON.stringify({ dish_id: item.dish_id, quantity: item.quantity }),
      });
    }
    await refreshGroup();
    addMessage("Your items have been added to the shared cart. The group checks every member's diet and allergens.", "genie");
  } catch (error) {
    addMessage(`Could not share cart: ${error.message}`, "genie");
  }
}

async function previewGroup() {
  try {
    groupConfirmation = await request(`/api/groups/${encodeURIComponent(group.id)}/preview`, {
      method: "POST", body: JSON.stringify({}),
    });
    groupHighValueApproved = false;
    document.querySelector("#group-confirm-note").textContent =
      `Review shared order: ₹${groupConfirmation.total}. ${groupConfirmation.items.length} dish type(s).` +
      (groupConfirmation.requires_extra_confirmation ? " This is above ₹2,000; click again to confirm the higher amount." : "");
    document.querySelector("#group-confirm").classList.remove("hidden");
    document.querySelector("#place-group-order").textContent =
      groupConfirmation.requires_extra_confirmation ? "Review high-value order" : "Place shared order";
  } catch (error) {
    addMessage(`Could not preview group order: ${error.message}`, "genie");
  }
}

async function placeGroupOrder() {
  if (!groupConfirmation || !group) return;
  if (groupConfirmation.requires_extra_confirmation && !groupHighValueApproved) {
    groupHighValueApproved = true;
    document.querySelector("#group-confirm-note").textContent =
      `The total is ₹${groupConfirmation.total}. Click again to explicitly approve this order above ₹2,000.`;
    document.querySelector("#place-group-order").textContent = "Confirm and place order";
    return;
  }
  try {
    const order = await request(`/api/groups/${encodeURIComponent(group.id)}/place`, {
      method: "POST",
      body: JSON.stringify({
        confirmation_id: groupConfirmation.confirmation_id,
        user_confirmed: groupHighValueApproved,
      }),
    });
    groupConfirmation = null;
    groupHighValueApproved = false;
    document.querySelector("#group-confirm").classList.add("hidden");
    await refreshGroup();
    addMessage(`Shared order placed. Order ID: ${order.order_id}.`, "genie");
    followOrder(order.order_id);
  } catch (error) {
    addMessage(`Could not place shared order: ${error.message}`, "genie");
  }
}

function startVoiceInput() {
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Recognition) {
    addMessage("Voice input is not supported in this browser. Try a current version of Chrome or Edge.", "genie");
    return;
  }
  if (listening && recognition) {
    recognition.stop();
    return;
  }
  recognition = new Recognition();
  recognition.lang = document.querySelector("#voice-language").value;
  recognition.interimResults = false;
  recognition.maxAlternatives = 1;
  recognition.onstart = () => {
    listening = true;
    document.querySelector("#voice-input").classList.add("listening");
    document.querySelector("#voice-input").textContent = "⏹";
  };
  recognition.onend = () => {
    listening = false;
    document.querySelector("#voice-input").classList.remove("listening");
    document.querySelector("#voice-input").textContent = "🎙";
  };
  recognition.onerror = event => {
    addMessage(`Voice input error: ${event.error}. You can still type your order.`, "genie");
  };
  recognition.onresult = event => {
    const transcript = event.results[0][0].transcript;
    messageInput.value = transcript;
    sendChat(transcript);
  };
  recognition.start();
}

function speakReply(text) {
  if (!document.querySelector("#voice-output").checked || !("speechSynthesis" in window)) return;
  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = document.querySelector("#voice-language").value;
  window.speechSynthesis.speak(utterance);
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
  await loadSuggestions();
  await loadSavedGroup();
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
      speakReply(replyNode.textContent);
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

document.querySelector("#voice-input").addEventListener("click", startVoiceInput);
document.querySelector("#refresh-suggestions").addEventListener("click", loadSuggestions);
document.querySelector("#create-group").addEventListener("click", createGroup);
document.querySelector("#join-group-form").addEventListener("submit", event => {
  event.preventDefault();
  joinGroup(groupInviteInput.value);
});
document.querySelector("#copy-invite").addEventListener("click", async () => {
  const inviteCode = localStorage.getItem("twiggy-group-invite");
  if (!inviteCode) return;
  const link = new URL("/", location.origin);
  link.searchParams.set("group", inviteCode);
  try {
    await navigator.clipboard.writeText(link.toString());
    addMessage("Invite link copied. Share it with your friends.", "genie");
  } catch {
    addMessage(`Copy this invite link: ${link}`, "genie");
  }
});
document.querySelector("#share-personal-cart").addEventListener("click", sharePersonalCart);
document.querySelector("#checkout-group").addEventListener("click", previewGroup);
document.querySelector("#place-group-order").addEventListener("click", placeGroupOrder);

ensureToken().catch(error => addMessage(error.message, "genie"));
