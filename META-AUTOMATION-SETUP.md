# Nuttyment Foods: WhatsApp & Instagram Automated Order Processing Guide

This update enables **end-to-end automated conversational ordering and notifications** directly through **WhatsApp** and **Instagram DMs**, completely integrated with your Cloudflare Pages Functions and D1 database (`nuttyment-orders`).

---

## 🚀 How It Works

```
Customer sends "Hi" / "Order"
       │
       ▼
Nuttyment Bot responds with 4 Flavours + Combo
(Peri Peri, Cheese, Pudina, Salt & Pepper @ ₹170)
       │
       ▼
Customer selects flavour & quantity (e.g. "1" -> "2 jars")
(Bot automatically checks live stock in Cloudflare D1)
       │
       ▼
Customer provides delivery details (Name, Phone, Address, Pincode)
       │
       ▼
Bot generates order summary & calculates COD total
       │
       ▼
Customer replies "CONFIRM"
       │
       ├─► 1. D1 Database creates order (NUT-YYYYMMDD-XXXX)
       ├─► 2. D1 automatically deducts product inventory
       ├─► 3. Customer receives instant WhatsApp/Instagram confirmation
       ├─► 4. Store Admin (+91 99212 14272) gets instant WhatsApp alert
       └─► 5. Customer can reply "TRACK" anytime for order status
```

---

## Step 1: Apply D1 Database Migration

In Cloudflare Dashboard:
1. Go to **Workers & Pages** → **D1 SQL Database** → **`nuttyment-orders`** → **Console**.
2. Run the SQL script from `migrations/0003_chat_sessions.sql`:

```sql
CREATE TABLE IF NOT EXISTS chat_sessions (
  session_id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  customer_name TEXT,
  state TEXT NOT NULL DEFAULT 'START',
  session_data TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_chat_sessions_sender ON chat_sessions(channel, sender_id);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_updated ON chat_sessions(updated_at DESC);
```

---

## Step 2: Meta for Developers Setup (WhatsApp & Instagram)

### A. Create Meta App
1. Go to [developers.facebook.com](https://developers.facebook.com) and sign in.
2. Click **My Apps** → **Create App**.
3. Select **Other** → **Business** as the app type.
4. Name the app: `Nuttyment Ordering Bot`.

### B. Add WhatsApp Business API
1. In your App Dashboard, scroll to **WhatsApp** and click **Set Up**.
2. Under **API Setup**:
   * Note down the **Phone number ID** (e.g., `109283746501928`).
   * For production, add Nuttyment's official store phone number (`+91 99212 14272`).
   * Generate a permanent **System User Access Token** in your Meta Business Suite under **Business Settings → System Users** with permissions:
     * `whatsapp_business_messaging`
     * `whatsapp_business_management`
     * `instagram_basic`
     * `instagram_manage_messages`

### C. Connect Instagram Professional Account (Optional for Instagram DMs)
1. Ensure your Instagram account `@nuttymentfoods` is a **Professional / Business Account**.
2. Link your Instagram account to your Facebook Business Page.
3. In Meta App Dashboard, add **Instagram Graph API** / **Messenger API for Instagram**.
4. In Instagram App settings: **Settings → Messages and story replies → Message controls → Allow access to messages** (toggle ON).

---

## Step 3: Configure Webhook in Meta Dashboard

1. In the left navigation of your Meta App, go to **WhatsApp → Configuration** (or **Webhooks**).
2. Click **Edit Webhook URL**:
   * **Callback URL:** `https://www.nuttyment.com/api/webhook/meta`
   * **Verify Token:** `nuttyment_meta_secret_2026` (or the custom secret you choose)
3. Click **Verify and Save**. Meta will send a GET challenge to your Cloudflare Pages endpoint and verify instantly.
4. Under **Webhook fields**, click **Manage** and subscribe to:
   * **`messages`** (for WhatsApp)
   * **`messages`** and **`messaging_postbacks`** (for Instagram)

---

## Step 4: Configure Cloudflare Pages Environment Variables

In your Cloudflare Dashboard:
1. Go to **Workers & Pages** → your Pages project → **Settings** → **Environment variables**.
2. Add these variables/secrets under **Production** (and Preview if testing):

| Variable Name | Value / Description |
|---|---|
| `META_VERIFY_TOKEN` | `nuttyment_meta_secret_2026` (matches verify token in Meta) |
| `WHATSAPP_PHONE_NUMBER_ID` | Your Phone Number ID from Meta WhatsApp API Setup |
| `META_ACCESS_TOKEN` | Your permanent Meta System User token |
| `STORE_PHONE` | `+919921214272` (receives admin WhatsApp alerts) |
| `STORE_EMAIL` | `nuttymentfoods@gmail.com` |

---

## 💬 Conversational Commands & Customer Experience

### Inbound Chat Flow:
1. **Greeting:** Customer sends `Hi`, `Hello`, `Order`, or `Menu`
   * Bot responds with active flavours from D1:
     1. Peri Peri Makhana (65g) - ₹170
     2. Cheesy Makhana (65g) - ₹170
     3. Pudina Makhana (65g) - ₹170
     4. Salt & Pepper Makhana (65g) - ₹170
     5. All 4 Flavours Combo - ₹680
2. **Quantity selection:**
   * Customer replies `1` -> Bot asks: `Selected: Peri Peri Makhana. How many jars?`
   * Customer replies `2` -> Bot adds 2 jars to cart and displays current cart total.
3. **Delivery address capture:**
   * Customer replies `CHECKOUT`
   * Bot asks for delivery information:
     * Name, Phone, Full Address, City, State, Pincode
   * Intelligent parser extracts details and formats a complete review card.
4. **Order Confirmation:**
   * Customer replies `CONFIRM`
   * Order is placed in Cloudflare D1 with order number `NUT-YYYYMMDD-XXXX`.
   * Finite stock is automatically deducted in D1.
   * Customer gets confirmation message.
   * Admin receives real-time WhatsApp alert with full delivery address and item breakdown.

### Utility Commands:
* `TRACK`: Checks the status of the customer's most recent order.
* `CANCEL` or `RESET`: Cancels the draft and clears the cart.

### Outbound Order Status Automation:
When you update an order's status in `admin.html` (e.g. to **Confirmed**, **Shipped**, or **Delivered**), Cloudflare Pages automatically dispatches an instant WhatsApp notification to the customer's phone!

---

## 🛠️ Deploying

Commit the changes to your GitHub branch connected to Cloudflare Pages:
```bash
git add .
git commit -m "Add WhatsApp and Instagram automated order processing and D1 session tracking"
git push
```
Cloudflare Pages will build and deploy the update in seconds.
