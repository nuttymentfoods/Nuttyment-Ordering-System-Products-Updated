const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type,authorization",
    "access-control-allow-methods": "GET,POST,PATCH,DELETE,OPTIONS"
  }
});

const enc = new TextEncoder();

function b64(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function sign(payload, secret) {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  return b64(await crypto.subtle.sign("HMAC", key, enc.encode(payload)));
}

// Only accept webhook calls that Meta signed with your app secret.
async function fromMeta(request, raw, secret) {
  if (!secret) return false;
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(raw)));
  const expected = "sha256=" + [...mac].map(b => b.toString(16).padStart(2, "0")).join("");
  return request.headers.get("x-hub-signature-256") === expected;
}

async function verifyToken(token, secret) {
  if (!token || !secret) return false;
  const [payloadPart, signature] = token.split(".");
  if (!payloadPart || !signature) return false;
  try {
    if ((await sign(payloadPart, secret)) !== signature) return false;
    const raw = atob(payloadPart.replace(/-/g, "+").replace(/_/g, "/"));
    const decoded = decodeURIComponent(Array.from(raw, c =>
      "%" + c.charCodeAt(0).toString(16).padStart(2, "0")
    ).join(""));
    const payload = JSON.parse(decoded);
    return payload.role === "admin" && Number(payload.exp) > Date.now();
  } catch {
    return false;
  }
}

function safe(value, max = 500) {
  return String(value ?? "").trim().replace(/[<>]/g, "").slice(0, max);
}

function auth(request, env) {
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  return verifyToken(token, env.ADMIN_TOKEN_SECRET || "");
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    throw new Error("Request body must contain valid JSON.");
  }
}

// ==========================================
// OUTBOUND MESSAGING (WhatsApp & Instagram)
// ==========================================

async function sendWhatsAppMessage(to, messageText, env, template) {
  const token = env.WHATSAPP_TOKEN || env.META_ACCESS_TOKEN;
  const phoneId = env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneId || !to) return false;

  // Clean phone number (e.g. "+91 90590 97497" -> "919059097497")
  const cleanTo = String(to).replace(/\D/g, "");
  if (!cleanTo || cleanTo.length < 10) return false;

  // Normalize 10-digit Indian numbers to international format (prefix 91)
  const recipient = cleanTo.length === 10 ? `91${cleanTo}` : cleanTo;

  try {
    const res = await fetch(`https://graph.facebook.com/v20.0/${phoneId}/messages`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: recipient,
        ...(template
          ? { type: "template", template }
          : { type: "text", text: { preview_url: false, body: messageText } })
      })
    });
    return res.ok;
  } catch (err) {
    console.error("WhatsApp message send error:", err);
    return false;
  }
}

async function sendInstagramMessage(recipientId, messageText, env) {
  const token = env.INSTAGRAM_TOKEN || env.META_ACCESS_TOKEN;
  if (!token || !recipientId) return false;

  try {
    const res = await fetch("https://graph.facebook.com/v20.0/me/messages", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        recipient: { id: recipientId },
        message: { text: messageText }
      })
    });
    return res.ok;
  } catch (err) {
    console.error("Instagram message send error:", err);
    return false;
  }
}

const STATUS_TEXT = {
  new: "received",
  confirmed: "confirmed",
  processing: "being packed",
  shipped: "shipped and on the way",
  delivered: "delivered",
  cancelled: "cancelled"
};

// Uses your approved Meta template when WHATSAPP_TEMPLATE is set (works any time).
// Without it, sends plain text, which only arrives within 24 hours of the customer's last message.
async function sendStatusUpdate(order, status, env) {
  const values = [order.customer_name, order.order_number, STATUS_TEXT[status] || status];
  const text = `Hi ${values[0]}, your Nuttyment order ${values[1]} is ${values[2]}.`;
  if (!env.WHATSAPP_TEMPLATE) return sendWhatsAppMessage(order.phone, text, env);
  return sendWhatsAppMessage(order.phone, text, env, {
    name: env.WHATSAPP_TEMPLATE,
    language: { code: env.WHATSAPP_TEMPLATE_LANG || "en" },
    components: [{ type: "body", parameters: values.map(v => ({ type: "text", text: String(v) })) }]
  });
}

async function notify(order, items, env) {
  const lines = items.map(item =>
    `${item.quantity} x ${item.product_name} (${item.pack_type})`
  ).join("\n");

  const message = [
    `New Nuttyment order ${order.order_number}`,
    `Customer: ${order.customer_name}`,
    `Phone: ${order.phone}`,
    `Email: ${order.email}`,
    "Items:", lines,
    `Total: ${order.currency} ${(order.total_paise / 100).toFixed(2)}`,
    `Payment: ${order.payment_method.toUpperCase()}`,
    `Ship to: ${order.address}, ${order.city}, ${order.state} ${order.postal_code}, ${order.country}`
  ].join("\n");

  let emailSent = false;
  if (env.RESEND_API_KEY) {
    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          from: env.EMAIL_FROM || "Nuttyment Orders <orders@resend.dev>",
          to: [env.STORE_EMAIL || "nuttymentfoods@gmail.com"],
          subject: `New order ${order.order_number}`,
          text: message
        })
      });
      emailSent = response.ok;
    } catch (error) {
      console.error("Nuttyment email notification failed:", error);
    }
  }

  // Instant WhatsApp alert to Store Owner/Admin
  const adminPhone = env.STORE_PHONE || "+919059097497";
  const adminWaAlert = [
    `🚨 *NEW ORDER RECEIVED!*`,
    `*Order:* ${order.order_number}`,
    `*Customer:* ${order.customer_name} (${order.phone})`,
    `*Items:*\n${lines}`,
    `*Total:* ${order.currency} ${(order.total_paise / 100).toFixed(2)} (COD)`,
    `*Address:* ${order.address}, ${order.city}, ${order.state} ${order.postal_code}`,
    order.notes ? `*Notes:* ${order.notes}` : ""
  ].filter(Boolean).join("\n");
  await sendWhatsAppMessage(adminPhone, adminWaAlert, env);

  // WhatsApp confirmation to the customer
  if (order.phone) await sendStatusUpdate(order, "new", env);

  return { emailSent };
}

// ==========================================
// CORE ORDER PLACEMENT (Shared DB Logic)
// ==========================================

async function placeOrderInDb({ name, email, phone, address, city, state, postal, country, notes, items, channel = "web" }, env) {
  if (!name || !phone || !address || !city || !state || !postal || !country || !Array.isArray(items) || items.length === 0) {
    return { ok: false, error: "Please complete all required fields and add at least one product.", status: 400 };
  }

  if (items.length > 20) {
    return { ok: false, error: "An order can contain no more than 20 different products.", status: 400 };
  }

  // Merge duplicate product IDs and strictly validate quantities.
  const quantityById = new Map();
  for (const raw of items) {
    const productId = safe(raw?.id, 80);
    const quantity = Number(raw?.quantity);
    if (!productId || !Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
      return { ok: false, error: "Each product must have a valid ID and a quantity from 1 to 50.", status: 400 };
    }
    const combined = (quantityById.get(productId) || 0) + quantity;
    if (combined > 50) {
      return { ok: false, error: "Maximum quantity for one product is 50.", status: 400 };
    }
    quantityById.set(productId, combined);
  }

  const requested = [...quantityById.entries()].map(([id, quantity]) => ({ id, quantity }));
  const products = [];
  let previewTotal = 0;

  for (const item of requested) {
    const product = await env.DB.prepare(
      "SELECT id,name,pack_type,price_paise,active,stock FROM products WHERE id=?"
    ).bind(item.id).first();

    if (!product || product.active !== 1) {
      return { ok: false, error: "One selected product is unavailable. Please refresh your cart.", status: 409 };
    }
    if (product.price_paise === null || product.price_paise === undefined ||
        !Number.isInteger(Number(product.price_paise)) || Number(product.price_paise) < 0) {
      return { ok: false, error: `Price is not configured correctly for ${product.name}.`, status: 409 };
    }
    if (product.stock !== null && Number(product.stock) < item.quantity) {
      return { ok: false, error: `Insufficient stock for ${product.name}. Available quantity: ${product.stock}.`, status: 409 };
    }

    previewTotal += Number(product.price_paise) * item.quantity;
    products.push({ ...product, quantity: item.quantity });
  }

  const orderId = crypto.randomUUID();
  const orderNumber = "NUT-" + new Date().toISOString().slice(0, 10).replace(/-/g, "") + "-" +
    crypto.randomUUID().slice(0, 6).toUpperCase();

  const requestedValues = requested.map(() => "(?, ?)").join(", ");
  const requestedBindings = requested.flatMap(item => [item.id, item.quantity]);
  const orderInsertSql = `
    WITH requested(id, quantity) AS (VALUES ${requestedValues}),
    valid_products AS (
      SELECT p.id, p.price_paise, r.quantity
      FROM requested r
      JOIN products p ON p.id = r.id
      WHERE p.active = 1
        AND p.price_paise IS NOT NULL
        AND (p.stock IS NULL OR p.stock >= r.quantity)
    ),
    totals AS (
      SELECT COALESCE(SUM(price_paise * quantity), 0) AS subtotal,
             COUNT(*) AS item_count
      FROM valid_products
    )
    INSERT INTO orders (
      id, order_number, customer_name, email, phone, address, city, state,
      postal_code, country, notes, payment_method, payment_status, order_status,
      subtotal_paise, shipping_paise, total_paise, currency
    )
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'cod', 'pending', 'new',
           subtotal, 0, subtotal, 'INR'
    FROM totals
    WHERE item_count = ?
  `;

  const statements = [
    env.DB.prepare(orderInsertSql).bind(
      ...requestedBindings,
      orderId, orderNumber, name, email || "order@nuttyment.com", phone, address, city, state,
      postal, country, notes ? `${notes} [Channel: ${channel}]` : `Channel: ${channel}`, requested.length
    )
  ];

  // Deduct finite stock in same D1 batch. NULL stock means unlimited.
  for (const item of requested) {
    statements.push(env.DB.prepare(`
      UPDATE products
      SET stock = stock - ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND stock IS NOT NULL AND stock >= ?
        AND EXISTS (SELECT 1 FROM orders WHERE id = ?)
    `).bind(item.quantity, item.id, item.quantity, orderId));
  }

  // Store snapshot in order_items
  for (const item of requested) {
    statements.push(env.DB.prepare(`
      INSERT INTO order_items (
        order_id, product_id, product_name, pack_type, quantity,
        unit_price_paise, line_total_paise, stock_managed, stock_deducted
      )
      SELECT ?, p.id, p.name, p.pack_type, ?, p.price_paise,
             p.price_paise * ?,
             CASE WHEN p.stock IS NULL THEN 0 ELSE 1 END,
             CASE WHEN p.stock IS NULL THEN 0 ELSE 1 END
      FROM products p
      WHERE p.id = ? AND p.active = 1
        AND EXISTS (SELECT 1 FROM orders WHERE id = ?)
    `).bind(orderId, item.quantity, item.quantity, item.id, orderId));
  }

  const results = await env.DB.batch(statements);
  const inserted = Number(results?.[0]?.meta?.changes || 0);
  if (inserted !== 1) {
    return {
      ok: false,
      error: "One or more products became unavailable or no longer have enough stock. Your order was not placed.",
      status: 409
    };
  }

  const order = {
    id: orderId,
    order_number: orderNumber,
    customer_name: name,
    email: email || "order@nuttyment.com",
    phone,
    address,
    city,
    state,
    postal_code: postal,
    country,
    notes: notes || "",
    payment_method: "cod",
    payment_status: "pending",
    order_status: "new",
    subtotal_paise: previewTotal,
    total_paise: previewTotal,
    currency: "INR"
  };

  const notifications = await notify(order, products, env);
  return { ok: true, order, products, notifications };
}

async function createCodOrder(request, env) {
  const body = await readJson(request);
  const name = safe(body.name, 100);
  const email = safe(body.email, 160);
  const phone = safe(body.phone, 30);
  const address = safe(body.address, 300);
  const city = safe(body.city, 100);
  const state = safe(body.state, 100);
  const postal = safe(body.postal_code, 20);
  const country = safe(body.country, 80);
  const notes = safe(body.notes, 500);

  if (body.payment_method && body.payment_method !== "cod") {
    return json({ error: "Only Cash on Delivery (COD) is currently available." }, 400);
  }

  if (email && !/^\S+@\S+\.\S+$/.test(email)) {
    return json({ error: "Please enter a valid email address." }, 400);
  }

  const res = await placeOrderInDb({
    name, email, phone, address, city, state, postal, country, notes, items: body.items, channel: "web"
  }, env);

  if (!res.ok) {
    return json({ error: res.error }, res.status || 400);
  }

  return json({
    order: {
      id: res.order.id,
      order_number: res.order.order_number,
      total_paise: res.order.total_paise,
      currency: "INR",
      payment_method: "cod"
    },
    payment: null,
    notifications: res.notifications
  });
}

// ==========================================
// CONVERSATIONAL COMMERCE (WhatsApp / Instagram Bot)
// ==========================================

async function getOrCreateSession(channel, senderId, senderName, env) {
  const sessionId = `${channel}:${senderId}`;
  let session = await env.DB.prepare(
    "SELECT * FROM chat_sessions WHERE session_id=?"
  ).bind(sessionId).first();

  if (!session) {
    const initialData = JSON.stringify({ items: [], address: null });
    await env.DB.prepare(`
      INSERT INTO chat_sessions (session_id, channel, sender_id, customer_name, state, session_data)
      VALUES (?, ?, ?, ?, 'START', ?)
      ON CONFLICT(session_id) DO NOTHING
    `).bind(sessionId, channel, senderId, senderName || "", initialData).run();

    return {
      session_id: sessionId,
      channel,
      sender_id: senderId,
      customer_name: senderName || "",
      state: "START",
      session_data: { items: [], address: null }
    };
  }

  try {
    session.session_data = JSON.parse(session.session_data || "{}");
  } catch {
    session.session_data = { items: [], address: null };
  }
  return session;
}

async function saveSession(sessionId, state, sessionData, env) {
  await env.DB.prepare(`
    UPDATE chat_sessions
    SET state=?, session_data=?, updated_at=CURRENT_TIMESTAMP
    WHERE session_id=?
  `).bind(state, JSON.stringify(sessionData || {}), sessionId).run();
}

function parseAddressText(rawText, defaultPhone = "", defaultName = "") {
  const text = String(rawText || "").trim();
  const lines = text.split(/[\r\n]+/).map(l => l.trim()).filter(Boolean);

  // Extract 6-digit Indian PIN code
  const pinMatch = text.match(/\b([1-9][0-9]{5})\b/);
  const postal = pinMatch ? pinMatch[1] : "";

  // Extract 10-digit Indian phone number
  const phoneMatch = text.match(/(?:(?:\+|0{0,2})91[\s-]*)?([6-9]\d{9})\b/);
  const phone = phoneMatch ? phoneMatch[1] : defaultPhone;

  // Extract email if present
  const emailMatch = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  const email = emailMatch ? emailMatch[0] : "";

  let name = defaultName;
  let address = "";
  let city = "";
  let state = "";

  // Check labeled key-value style
  const nameLbl = text.match(/name\s*[:=-]\s*([^\n,]+)/i);
  const cityLbl = text.match(/city\s*[:=-]\s*([^\n,]+)/i);
  const stateLbl = text.match(/state\s*[:=-]\s*([^\n,]+)/i);
  const addrLbl = text.match(/address\s*[:=-]\s*([^\n]+)/i);

  if (nameLbl) name = nameLbl[1].trim();
  if (cityLbl) city = cityLbl[1].trim();
  if (stateLbl) state = stateLbl[1].trim();
  if (addrLbl) address = addrLbl[1].trim();

  // If not labeled, split by comma or newline: Name, Address..., City, State, Pincode
  if (!address || !city || !state) {
    const parts = text.split(/[\n,]+/).map(p => p.trim()).filter(p => {
      if (!p || /^(name|city|state|address|mobile|phone|pincode)\s*[:=-]/i.test(p)) return false;
      if (pinMatch && p.includes(pinMatch[1])) return false;
      if (phoneMatch && p.includes(phoneMatch[1])) return false;
      if (emailMatch && p.includes(emailMatch[0])) return false;
      return true;
    });

    if (!nameLbl && parts.length >= 4) name = parts.shift();
    if (!state && parts.length >= 2) state = parts.pop();
    if (!city && parts.length >= 2) city = parts.pop();
    if (!address) address = parts.join(", ");
  }

  name = name || "Valued Customer";

  return { name, phone, email, address, city, state, postal, country: "India" };
}

async function handleChatMessage(channel, senderId, senderName, incomingText, env) {
  const text = String(incomingText || "").trim();
  const lower = text.toLowerCase();
  const session = await getOrCreateSession(channel, senderId, senderName, env);
  let state = session.state;
  let data = session.session_data || { items: [], address: null };

  // Helper to send reply
  async function reply(msg) {
    if (channel === "whatsapp") {
      await sendWhatsAppMessage(senderId, msg, env);
    } else if (channel === "instagram") {
      await sendInstagramMessage(senderId, msg, env);
    }
  }

  // Global Cancel/Reset Command
  if (["cancel", "reset", "stop", "abort"].includes(lower)) {
    await saveSession(session.session_id, "START", { items: [], address: null }, env);
    return await reply("❌ Your order draft has been cancelled.\n\nReply *HI* anytime to explore our crunchy makhana flavours and start fresh!");
  }

  // Global Track Order Command
  if (lower === "track" || lower.startsWith("status")) {
    const cleanPhone = String(senderId).replace(/\D/g, "").slice(-10);
    const order = await env.DB.prepare(`
      SELECT order_number, order_status, total_paise, created_at, customer_name
      FROM orders
      WHERE phone LIKE ? OR notes LIKE ?
      ORDER BY created_at DESC LIMIT 1
    `).bind(`%${cleanPhone}%`, `%${senderId}%`).first();

    if (!order) {
      return await reply("🔍 No recent orders found for your account.\n\nReply *HI* to see our menu and place a fresh order!");
    }

    const statusIcons = {
      new: "⏳ New (Order received & being packed)",
      confirmed: "✅ Confirmed",
      processing: "👨‍🍳 Packing in progress",
      shipped: "🚚 Dispatched & On the way",
      delivered: "🎉 Delivered",
      cancelled: "❌ Cancelled"
    };

    return await reply([
      `📦 *Your Nuttyment Order Status:*`,
      `*Order Number:* ${order.order_number}`,
      `*Status:* ${statusIcons[order.order_status] || order.order_status}`,
      `*Amount:* ₹${(order.total_paise / 100).toFixed(2)} (Cash on Delivery)`,
      `*Order Date:* ${order.created_at.slice(0, 10)}`,
      ``,
      `For any questions, call/WhatsApp our support line: ${env.STORE_PHONE || "+91 90590 97497"}`
    ].join("\n"));
  }

  // Fetch active products
  const { results: products = [] } = await env.DB.prepare(
    "SELECT id, name, pack_type, price_paise, stock FROM products WHERE active=1 ORDER BY sort_order, name"
  ).all();

  function formatCatalog() {
    let msg = [
      `🍿 *Welcome to Nuttyment Foods!*`,
      `Crunchy, slow-roasted Foxnuts (Makhana) - pure healthy snacking!`,
      `Cash on Delivery (COD) available.\n`,
      `*Choose your favourite flavour:*`
    ];

    products.forEach((p, index) => {
      const price = (p.price_paise / 100).toFixed(0);
      const stockInfo = p.stock !== null && p.stock < 10 ? ` (Only ${p.stock} left!)` : "";
      msg.push(`${index + 1}️⃣ *${p.name}* (${p.pack_type}) - ₹${price}${stockInfo}`);
    });

    if (products.length >= 4) {
      const comboTotal = products.reduce((acc, p) => acc + p.price_paise, 0) / 100;
      msg.push(`${products.length + 1}️⃣ *All ${products.length} Flavours Hamper (1 each)* - ₹${comboTotal.toFixed(0)}`);
    }

    msg.push(`\n👉 Reply with a number from 1 to ${products.length + (products.length >= 4 ? 1 : 0)}.`);
    msg.push(`👉 Reply *TRACK* to check an existing order status.`);
    return msg.join("\n");
  }

  // Welcome / Menu Command
  if (state === "START" || ["hi", "hello", "hey", "menu", "order", "namaste", "products", "flavours"].includes(lower)) {
    await saveSession(session.session_id, "AWAIT_PRODUCT", { items: [], address: null }, env);
    return await reply(formatCatalog());
  }

  // State: AWAIT_PRODUCT
  if (state === "AWAIT_PRODUCT") {
    let chosenProduct = null;
    let isCombo = false;

    if (lower === String(products.length + 1) || lower.includes("hamper") || lower.includes("combo") || lower.includes("all 4")) {
      isCombo = true;
    } else {
      const num = parseInt(lower, 10);
      if (!isNaN(num) && num >= 1 && num <= products.length) {
        chosenProduct = products[num - 1];
      } else {
        chosenProduct = products.find(p => lower.includes(p.name.toLowerCase()) || lower.includes(p.id.toLowerCase()));
      }
    }

    if (isCombo) {
      data.items = products.map(p => ({
        id: p.id,
        name: p.name,
        pack_type: p.pack_type,
        price_paise: p.price_paise,
        quantity: 1
      }));
      await saveSession(session.session_id, "AWAIT_CART_ACTION", data, env);

      const total = (data.items.reduce((s, i) => s + i.price_paise * i.quantity, 0) / 100).toFixed(0);
      return await reply([
        `🛒 *Cart Updated: All Flavours Combo Added!*`,
        ...data.items.map(i => `• 1 x ${i.name} (₹${(i.price_paise / 100).toFixed(0)})`),
        `*Subtotal:* ₹${total} (Cash on Delivery)`,
        ``,
        `What would you like to do next?`,
        `👉 Reply *CHECKOUT* to enter your delivery address`,
        `👉 Reply *ADD* to add more flavours`,
        `👉 Reply *CANCEL* to restart`
      ].join("\n"));
    }

    if (!chosenProduct) {
      return await reply([
        `⚠️ Please reply with a valid option (1 to ${products.length + (products.length >= 4 ? 1 : 0)}).`,
        ``,
        formatCatalog()
      ].join("\n"));
    }

    data.pending_product = {
      id: chosenProduct.id,
      name: chosenProduct.name,
      pack_type: chosenProduct.pack_type,
      price_paise: chosenProduct.price_paise
    };

    await saveSession(session.session_id, "AWAIT_QUANTITY", data, env);
    return await reply(`Great choice! Selected: *${chosenProduct.name}* (₹${(chosenProduct.price_paise / 100).toFixed(0)}).\n\nHow many jars would you like? (Reply with a number: 1, 2, 3...)`);
  }

  // State: AWAIT_QUANTITY
  if (state === "AWAIT_QUANTITY") {
    const qty = parseInt(lower, 10);
    if (isNaN(qty) || qty < 1 || qty > 50) {
      return await reply("⚠️ Please enter a valid quantity between 1 and 50 (e.g. 1, 2, 3...).");
    }

    const pending = data.pending_product;
    if (!pending) {
      await saveSession(session.session_id, "AWAIT_PRODUCT", data, env);
      return await reply(formatCatalog());
    }

    // Check finite stock
    const prod = products.find(p => p.id === pending.id);
    if (prod && prod.stock !== null && prod.stock < qty) {
      return await reply(`⚠️ Sorry, only ${prod.stock} jars available in stock for ${prod.name}. Please enter a quantity up to ${prod.stock}:`);
    }

    if (!Array.isArray(data.items)) data.items = [];
    const existingIndex = data.items.findIndex(i => i.id === pending.id);
    if (existingIndex >= 0) {
      data.items[existingIndex].quantity += qty;
    } else {
      data.items.push({
        id: pending.id,
        name: pending.name,
        pack_type: pending.pack_type,
        price_paise: pending.price_paise,
        quantity: qty
      });
    }
    delete data.pending_product;

    await saveSession(session.session_id, "AWAIT_CART_ACTION", data, env);

    const cartLines = data.items.map(i =>
      `• ${i.quantity} x ${i.name} = ₹${((i.price_paise * i.quantity) / 100).toFixed(0)}`
    ).join("\n");
    const total = (data.items.reduce((s, i) => s + i.price_paise * i.quantity, 0) / 100).toFixed(0);

    return await reply([
      `🛒 *Your Cart:*`,
      cartLines,
      `*Total:* ₹${total} (Cash on Delivery)`,
      ``,
      `What would you like to do next?`,
      `👉 Reply *CHECKOUT* to enter your delivery address`,
      `👉 Reply *ADD* to add another flavour`,
      `👉 Reply *CANCEL* to reset`
    ].join("\n"));
  }

  // State: AWAIT_CART_ACTION
  if (state === "AWAIT_CART_ACTION") {
    if (["add", "more", "another"].includes(lower)) {
      await saveSession(session.session_id, "AWAIT_PRODUCT", data, env);
      return await reply(formatCatalog());
    }

    if (["checkout", "done", "order", "proceed", "yes"].includes(lower)) {
      await saveSession(session.session_id, "AWAIT_ADDRESS", data, env);
      return await reply([
        `📍 *Delivery Details Needed:*`,
        `Please reply with your full delivery information in a single message:\n`,
        `*Name:* Your Full Name`,
        `*Mobile:* 10-digit Phone Number`,
        `*Address:* Flat/House no., Street, Landmark`,
        `*City:* City name`,
        `*State:* State name`,
        `*Pincode:* 6-digit Pincode`,
        ``,
        `*(Or type it simply: Rahul Sharma, 9876543210, Flat 402 Green Heights Alkapuri, Vadodara, Gujarat, 390007)*`
      ].join("\n"));
    }

    // If user entered a number directly, handle product selection
    const num = parseInt(lower, 10);
    if (!isNaN(num) && num >= 1 && num <= products.length) {
      const chosenProduct = products[num - 1];
      data.pending_product = {
        id: chosenProduct.id,
        name: chosenProduct.name,
        pack_type: chosenProduct.pack_type,
        price_paise: chosenProduct.price_paise
      };
      await saveSession(session.session_id, "AWAIT_QUANTITY", data, env);
      return await reply(`Selected: *${chosenProduct.name}*.\nHow many jars would you like? (Reply with a number: 1, 2, 3...)`);
    }

    return await reply("Reply *CHECKOUT* to proceed with your address, or *ADD* to choose more flavours.");
  }

  // State: AWAIT_ADDRESS
  if (state === "AWAIT_ADDRESS") {
    const defaultPhone = channel === "whatsapp" ? senderId : "";
    const parsed = parseAddressText(text, defaultPhone, senderName);

    // Validate minimum required delivery information
    if (!parsed.postal || parsed.postal.length !== 6) {
      return await reply("⚠️ Please make sure to include a valid 6-digit Pincode in your address!");
    }
    if (!parsed.phone || parsed.phone.length < 10) {
      return await reply("⚠️ Please provide a valid 10-digit mobile number so our delivery courier can contact you!");
    }
    if (!parsed.address || parsed.address.length < 5) {
      return await reply("⚠️ Please provide your full street address/house number.");
    }

    if (!parsed.city || !parsed.state) {
      return await reply("⚠️ Please send it all in one message, separated by commas: Name, Mobile, Address, City, State, Pincode");
    }

    data.address = parsed;
    await saveSession(session.session_id, "AWAIT_CONFIRM", data, env);

    const cartLines = data.items.map(i =>
      `• ${i.quantity} x ${i.name} = ₹${((i.price_paise * i.quantity) / 100).toFixed(0)}`
    ).join("\n");
    const total = (data.items.reduce((s, i) => s + i.price_paise * i.quantity, 0) / 100).toFixed(0);

    return await reply([
      `📋 *Please Review Your Nuttyment Order:*`,
      ``,
      `*Items:*\n${cartLines}`,
      `*Total Amount:* ₹${total} (Cash on Delivery)`,
      ``,
      `*Deliver To:*`,
      `${parsed.name}`,
      `📞 +91 ${parsed.phone.slice(-10)}`,
      `📍 ${parsed.address}, ${parsed.city}, ${parsed.state} - ${parsed.postal}`,
      ``,
      `👉 Reply *CONFIRM* to place your order!`,
      `👉 Reply *EDIT* to resend your delivery address`,
      `👉 Reply *CANCEL* to abort`
    ].join("\n"));
  }

  // State: AWAIT_CONFIRM
  if (state === "AWAIT_CONFIRM") {
    if (["edit", "change", "address"].includes(lower)) {
      await saveSession(session.session_id, "AWAIT_ADDRESS", data, env);
      return await reply("Please send your updated delivery address details in one message:");
    }

    if (["confirm", "yes", "ok", "place order", "done", "confirm order"].includes(lower)) {
      if (!data.items || data.items.length === 0 || !data.address) {
        await saveSession(session.session_id, "START", { items: [], address: null }, env);
        return await reply("Your session expired. Please reply *HI* to start a fresh order!");
      }

      const orderResult = await placeOrderInDb({
        name: data.address.name,
        email: data.address.email || "chat-order@nuttyment.com",
        phone: data.address.phone,
        address: data.address.address,
        city: data.address.city,
        state: data.address.state,
        postal: data.address.postal,
        country: data.address.country || "India",
        notes: `Placed via ${channel.toUpperCase()} bot. Sender: ${senderId}`,
        items: data.items,
        channel
      }, env);

      if (!orderResult.ok) {
        await saveSession(session.session_id, "START", { items: [], address: null }, env);
        return await reply(`⚠️ ${orderResult.error}\n\nReply *HI* to browse our flavours again.`);
      }

      // Order created successfully! Reset session.
      await saveSession(session.session_id, "START", { items: [], address: null }, env);

      const totalFormatted = (orderResult.order.total_paise / 100).toFixed(0);
      return await reply([
        `🎉 *THANK YOU, ${orderResult.order.customer_name.toUpperCase()}!*`,
        `Your Nuttyment order has been successfully placed!`,
        ``,
        `📦 *Order Number:* ${orderResult.order.order_number}`,
        `💰 *Amount to Pay:* ₹${totalFormatted} (Cash on Delivery)`,
        `🚚 *Dispatch:* Packed & dispatched within 24-48 hours.`,
        ``,
        `We will send you updates here when your crunchy makhana ships.`,
        `Reply *TRACK* anytime to check order status!`
      ].join("\n"));
    }

    return await reply("👉 Reply *CONFIRM* to place your order, *EDIT* to change address, or *CANCEL* to abort.");
  }

  // Fallback
  return await reply("Reply *HI* to see our menu, or *TRACK* to check your order status.");
}

// ==========================================
// MAIN PAGES FUNCTIONS REQUEST DISPATCHER
// ==========================================

export async function onRequest({ request, env }) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });

  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, "").replace(/\/$/, "");

  try {
    if (!env.DB) return json({ error: "D1 database binding DB is missing." }, 500);

    // ----------------------------------------------------
    // META WEBHOOK (WhatsApp & Instagram Automation)
    // ----------------------------------------------------
    if (path === "webhook/meta" || path === "webhook" || path === "meta") {
      // 1. Verification Request from Meta
      if (request.method === "GET") {
        const mode = url.searchParams.get("hub.mode");
        const token = url.searchParams.get("hub.verify_token");
        const challenge = url.searchParams.get("hub.challenge");

        if (mode === "subscribe" && token === (env.META_VERIFY_TOKEN || "nuttyment_meta_secret_2026")) {
          return new Response(challenge, {
            status: 200,
            headers: { "content-type": "text/plain" }
          });
        }
        return new Response("Forbidden", { status: 403 });
      }

      // 2. Inbound Events from Meta
      if (request.method === "POST") {
        const raw = await request.text();
        if (!await fromMeta(request, raw, env.META_APP_SECRET)) {
          return json({ error: "Invalid signature." }, 401);
        }
        let body;
        try { body = JSON.parse(raw); } catch { return json({ error: "Invalid JSON." }, 400); }

        // WhatsApp Business Cloud API Events
        if (body.object === "whatsapp_business_account" && Array.isArray(body.entry)) {
          for (const entry of body.entry) {
            for (const change of (entry.changes || [])) {
              const value = change?.value;
              if (value && Array.isArray(value.messages)) {
                for (const msg of value.messages) {
                  const from = msg.from;
                  const contact = (value.contacts || []).find(c => c.wa_id === from);
                  const senderName = contact?.profile?.name || "Customer";

                  let text = "";
                  if (msg.type === "text") text = msg.text?.body;
                  else if (msg.type === "interactive") {
                    text = msg.interactive?.button_reply?.title ||
                           msg.interactive?.list_reply?.title ||
                           msg.interactive?.button_reply?.id ||
                           msg.interactive?.list_reply?.id;
                  }

                  if (text) {
                    await handleChatMessage("whatsapp", from, senderName, text, env);
                  }
                }
              }
            }
          }
          return json({ status: "ok" });
        }

        // Instagram Messaging API Events
        if (body.object === "instagram" && Array.isArray(body.entry)) {
          for (const entry of body.entry) {
            for (const messaging of (entry.messaging || [])) {
              const senderId = messaging?.sender?.id;
              const text = messaging?.message?.text || messaging?.message?.quick_reply?.payload;
              if (senderId && text) {
                await handleChatMessage("instagram", senderId, "Instagram Customer", text, env);
              }
            }
          }
          return json({ status: "ok" });
        }

        return json({ status: "ignored" });
      }

      return json({ error: "Method not allowed" }, 405);
    }

    // ----------------------------------------------------
    // STOREFRONT API ENDPOINTS
    // ----------------------------------------------------
    if (path === "products" && request.method === "GET") {
      const { results = [] } = await env.DB.prepare(`
        SELECT id,name,description,image,pack_type,price_paise,currency,stock
        FROM products WHERE active=1 ORDER BY sort_order, name
      `).all();
      return json({ products: results });
    }

    if (path === "orders" && request.method === "POST") {
      return await createCodOrder(request, env);
    }

    if (path === "payments/verify") {
      return json({ error: "Online payments are disabled. Only COD is available." }, 410);
    }

    // ----------------------------------------------------
    // ADMIN API ENDPOINTS
    // ----------------------------------------------------
    if (path === "admin/login" && request.method === "POST") {
      const body = await readJson(request);
      if (!env.ADMIN_PASSWORD || !env.ADMIN_TOKEN_SECRET) {
        return json({ error: "Admin credentials are not configured in Cloudflare Production settings." }, 503);
      }
      if (!body.password || body.password !== env.ADMIN_PASSWORD) {
        return json({ error: "Incorrect admin password." }, 401);
      }
      const payload = b64(enc.encode(JSON.stringify({
        exp: Date.now() + 8 * 60 * 60 * 1000,
        role: "admin"
      })));
      return json({ token: payload + "." + await sign(payload, env.ADMIN_TOKEN_SECRET) });
    }

    if (path.startsWith("admin/")) {
      if (!await auth(request, env)) return json({ error: "Please sign in again." }, 401);

      if (path === "admin/orders" && request.method === "GET") {
        const { results = [] } = await env.DB.prepare(
          "SELECT * FROM orders ORDER BY created_at DESC LIMIT 300"
        ).all();
        for (const order of results) {
          const { results: items = [] } = await env.DB.prepare(
            "SELECT * FROM order_items WHERE order_id=?"
          ).bind(order.id).all();
          order.items = items;
        }
        return json({ orders: results });
      }

      if (path === "admin/reports" && request.method === "GET") {
        const { results = [] } = await env.DB.prepare(`
          SELECT total_paise,payment_method,payment_status,order_status
          FROM orders ORDER BY created_at DESC LIMIT 300
        `).all();
        const summary = {
          order_count: results.length,
          total_value_paise: 0,
          paid_revenue_paise: 0,
          cod_orders: 0,
          paid_orders: 0,
          pending_payment: 0,
          delivered_orders: 0,
          cancelled_orders: 0
        };
        for (const order of results) {
          summary.total_value_paise += Number(order.total_paise) || 0;
          if (order.payment_status === "paid") {
            summary.paid_orders++;
            summary.paid_revenue_paise += Number(order.total_paise) || 0;
          } else summary.pending_payment++;
          if (order.payment_method === "cod") summary.cod_orders++;
          if (order.order_status === "delivered") summary.delivered_orders++;
          if (order.order_status === "cancelled") summary.cancelled_orders++;
        }
        return json({ summary, scope: "latest_300" });
      }

      if (path === "admin/orders" && request.method === "DELETE") {
        const body = await readJson(request);
        const id = safe(body.id, 80);
        if (!id) return json({ error: "Order ID is required." }, 400);
        const existing = await env.DB.prepare("SELECT id FROM orders WHERE id=?").bind(id).first();
        if (!existing) return json({ error: "Order not found." }, 404);

        await env.DB.batch([
          env.DB.prepare(`
            UPDATE products
            SET stock = stock + (
              SELECT COALESCE(SUM(oi.quantity),0)
              FROM order_items oi
              WHERE oi.order_id=? AND oi.product_id=products.id AND oi.stock_deducted=1
            ), updated_at=CURRENT_TIMESTAMP
            WHERE stock IS NOT NULL AND EXISTS (
              SELECT 1 FROM order_items oi
              WHERE oi.order_id=? AND oi.product_id=products.id AND oi.stock_deducted=1
            )
          `).bind(id, id),
          env.DB.prepare("DELETE FROM order_items WHERE order_id=?").bind(id),
          env.DB.prepare("DELETE FROM orders WHERE id=?").bind(id)
        ]);
        return json({ ok: true, stock_restored: true });
      }

      if (path === "admin/orders/status" && request.method === "PATCH") {
        const body = await readJson(request);
        const id = safe(body.id, 80);
        const status = safe(body.status, 30);
        const allowed = ["new", "confirmed", "processing", "shipped", "delivered", "cancelled"];
        if (!id || !allowed.includes(status)) return json({ error: "A valid order ID and status are required." }, 400);

        const existing = await env.DB.prepare(
          "SELECT id,order_status,order_number,customer_name,phone FROM orders WHERE id=?"
        ).bind(id).first();
        if (!existing) return json({ error: "Order not found." }, 404);
        if (existing.order_status === status) return json({ ok: true, unchanged: true });

        if (status === "cancelled") {
          const results = await env.DB.batch([
            env.DB.prepare(`
              UPDATE orders SET order_status='cancelled',updated_at=CURRENT_TIMESTAMP
              WHERE id=? AND order_status=?
            `).bind(id, existing.order_status),
            env.DB.prepare(`
              UPDATE products
              SET stock = stock + (
                SELECT COALESCE(SUM(oi.quantity),0)
                FROM order_items oi
                WHERE oi.order_id=? AND oi.product_id=products.id AND oi.stock_deducted=1
              ), updated_at=CURRENT_TIMESTAMP
              WHERE stock IS NOT NULL AND EXISTS (
                SELECT 1 FROM order_items oi
                WHERE oi.order_id=? AND oi.product_id=products.id AND oi.stock_deducted=1
              ) AND EXISTS (SELECT 1 FROM orders WHERE id=? AND order_status='cancelled')
            `).bind(id, id, id),
            env.DB.prepare(`
              UPDATE order_items SET stock_deducted=0
              WHERE order_id=? AND stock_deducted=1
                AND EXISTS (SELECT 1 FROM orders WHERE id=? AND order_status='cancelled')
            `).bind(id, id)
          ]);
          if (Number(results?.[0]?.meta?.changes || 0) !== 1) {
            return json({ error: "Order status was not changed. Refresh and try again." }, 409);
          }
          const notified = await sendStatusUpdate(existing, status, env);
          return json({ ok: true, stock_restored: true, notified });
        }

        if (existing.order_status === "cancelled") {
          const results = await env.DB.batch([
            env.DB.prepare(`
              UPDATE orders SET order_status=?,updated_at=CURRENT_TIMESTAMP
              WHERE id=? AND order_status='cancelled'
                AND NOT EXISTS (
                  SELECT 1 FROM order_items oi
                  JOIN products p ON p.id=oi.product_id
                  WHERE oi.order_id=orders.id
                    AND oi.stock_managed=1 AND oi.stock_deducted=0
                    AND p.stock IS NOT NULL AND p.stock < oi.quantity
                )
            `).bind(status, id),
            env.DB.prepare(`
              UPDATE products
              SET stock=stock-(
                SELECT oi.quantity FROM order_items oi
                WHERE oi.order_id=? AND oi.product_id=products.id
                  AND oi.stock_managed=1 AND oi.stock_deducted=0 LIMIT 1
              ), updated_at=CURRENT_TIMESTAMP
              WHERE stock IS NOT NULL AND EXISTS (
                SELECT 1 FROM order_items oi
                WHERE oi.order_id=? AND oi.product_id=products.id
                  AND oi.stock_managed=1 AND oi.stock_deducted=0
              ) AND EXISTS (SELECT 1 FROM orders WHERE id=? AND order_status=?)
            `).bind(id, id, id, status),
            env.DB.prepare(`
              UPDATE order_items SET stock_deducted=1
              WHERE order_id=? AND stock_managed=1 AND stock_deducted=0
                AND EXISTS (SELECT 1 FROM products p WHERE p.id=order_items.product_id AND p.stock IS NOT NULL)
                AND EXISTS (SELECT 1 FROM orders WHERE id=? AND order_status=?)
            `).bind(id, id, status)
          ]);
          if (Number(results?.[0]?.meta?.changes || 0) !== 1) {
            return json({ error: "Not enough stock to reopen this cancelled order. The status was not changed." }, 409);
          }
          const notified = await sendStatusUpdate(existing, status, env);
          return json({ ok: true, stock_deducted: true, notified });
        }

        const result = await env.DB.prepare(`
          UPDATE orders SET order_status=?,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND order_status=?
        `).bind(status, id, existing.order_status).run();
        if (!Number(result?.meta?.changes || 0)) return json({ error: "Order status was not changed. Refresh and try again." }, 409);

        const notified = status === "new" ? false : await sendStatusUpdate(existing, status, env);
        return json({ ok: true, notified });
      }

      if (path === "admin/orders/payment" && request.method === "PATCH") {
        const body = await readJson(request);
        const id = safe(body.id, 80);
        const paymentStatus = body.paid === true ? "paid" : "pending";
        const result = await env.DB.prepare(`
          UPDATE orders SET payment_status=?,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND order_status<>'cancelled'
        `).bind(paymentStatus, id).run();
        if (!Number(result?.meta?.changes || 0)) return json({ error: "Order not found or cancelled." }, 409);
        return json({ ok: true, payment_status: paymentStatus });
      }

      if (path === "admin/products/position" && request.method === "PATCH") {
        const body = await readJson(request);
        const position = Number(body.position);
        if (!Number.isInteger(position) || position < 1 || position > 999) {
          return json({ error: "Position must be a number from 1 to 999." }, 400);
        }
        await env.DB.prepare("UPDATE products SET sort_order=? WHERE id=?")
          .bind(position, safe(body.id, 80)).run();
        return json({ ok: true });
      }

      if (path === "admin/products" && request.method === "GET") {
        const { results = [] } = await env.DB.prepare("SELECT * FROM products ORDER BY sort_order, name").all();
        return json({ products: results });
      }

      if (path === "admin/products" && request.method === "POST") {
        const body = await readJson(request);
        const name = safe(body.name, 120);
        const description = safe(body.description, 500);
        const image = safe(body.image, 500);
        const pack = safe(body.pack_type, 60);
        const price = Math.round(Number(body.price) * 100);
        const stock = body.stock === "" || body.stock === undefined || body.stock === null
          ? null : Number(body.stock);
        if (!name || !pack || !Number.isFinite(price) || price <= 0) {
          return json({ error: "Enter a product name, pack size and a valid price greater than zero." }, 400);
        }
        if (stock !== null && (!Number.isInteger(stock) || stock < 0)) {
          return json({ error: "Stock must be a non-negative whole number or left blank." }, 400);
        }
        const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "product";
        const id = `${slug}-${crypto.randomUUID().slice(0, 8)}`;
        await env.DB.prepare(`
          INSERT INTO products(id,name,description,image,pack_type,price_paise,currency,active,stock)
          VALUES(?,?,?,?,?,?,?,1,?)
        `).bind(id, name, description, image, pack, price, "INR", stock).run();
        return json({ ok: true, id });
      }

      if (path === "admin/products" && request.method === "DELETE") {
        const body = await readJson(request);
        const id = safe(body.id, 80);
        if (!id) return json({ error: "Product ID is required." }, 400);
        const result = await env.DB.prepare(
          "UPDATE products SET active=0,updated_at=CURRENT_TIMESTAMP WHERE id=?"
        ).bind(id).run();
        if (!Number(result?.meta?.changes || 0)) return json({ error: "Product not found." }, 404);
        return json({ ok: true });
      }

      if (path === "admin/products" && request.method === "PATCH") {
        const body = await readJson(request);
        const id = safe(body.id, 80);
        const name = safe(body.name, 120);
        const description = safe(body.description, 500);
        const image = safe(body.image, 500);
        const pack = safe(body.pack_type, 60);
        const price = body.price === null || body.price === "" ? null : Math.round(Number(body.price) * 100);
        const stock = body.stock === "" || body.stock === null || body.stock === undefined
          ? null : Number(body.stock);
        if (!id || !name || !pack) return json({ error: "Product ID, name and pack size are required." }, 400);
        if (price !== null && (!Number.isFinite(price) || price < 0)) return json({ error: "Invalid price." }, 400);
        if (stock !== null && (!Number.isInteger(stock) || stock < 0)) {
          return json({ error: "Stock must be a non-negative whole number or left blank." }, 400);
        }
        const result = await env.DB.prepare(`
          UPDATE products SET name=?,description=?,image=?,pack_type=?,price_paise=?,stock=?,active=?,updated_at=CURRENT_TIMESTAMP
          WHERE id=?
        `).bind(name, description, image, pack, price, stock, body.active ? 1 : 0, id).run();
        if (!Number(result?.meta?.changes || 0)) return json({ error: "Product not found." }, 404);
        return json({ ok: true });
      }
    }

    return json({ error: "Not found." }, 404);
  } catch (error) {
    console.error("Nuttyment API error:", error);
    if (error?.message === "Request body must contain valid JSON.") return json({ error: error.message }, 400);
    return json({ error: "Server error. Please try again later." }, 500);
  }
}
