# Universal Data Connectors Guide

Connect the chatbot to your **existing business data** without migrating databases or rewriting your website.

## Support Matrix (Honest Status)

| Connector | Status | Notes |
| :--- | :--- | :--- |
| **PostgreSQL** | Implemented | Read-only transactions (`BEGIN READ ONLY`), explicit table/column allowlists, parameterized `$1, $2` queries. Never executes AI-generated SQL. |
| **Supabase (PostgreSQL)** | Implemented | Uses the same hardened read-only PostgreSQL connector with your Supabase connection string. |
| **REST API** | Implemented | SSRF-guarded read-only HTTP GET with templated parameters and allowlisted response field projection. |
| **Website Content** | Implemented | Bounded `robots.txt`-respecting page extraction with chunked retrieval and source URLs. |
| **JSON Dataset** | Implemented | Structured JSON arrays with budget/price, category, inventory, and customer-scoped filtering. |
| **CSV File** | Implemented | RFC-4180 CSV parser with numeric coercion and typed filters. |
| **Docs & PDF** | Implemented | Markdown, plain text, and selectable-text PDF retrieval via zero-dependency `unpdf`. |
| **MySQL** | Planned | Interface reserved; not yet implemented. |
| **MongoDB** | Planned | Interface reserved; not yet implemented. |
| **Firebase / Firestore** | Planned | Interface reserved; not yet implemented. |

## Security Guarantees

1. **Server-side only:** Database credentials and API keys live in environment variables referenced by name (`connectionStringEnv`, `apiKeyEnv`). They are never returned by public endpoints or shipped in the browser widget.
2. **Read-only by default:** PostgreSQL connectors run inside `BEGIN READ ONLY`. REST connectors perform `GET` only.
3. **Allowlists only:** Every SQL table, column, and REST response field must be explicitly listed.
4. **No unrestricted AI SQL:** Gemini only receives typed tool declarations (`query`, `minPrice`, `maxPrice`, `category`, `dietary`, `date`, `orderId`, `inStockOnly`).
5. **Customer-level isolation:** Set `requiresCustomerAuth: true` and `customerIdField` on private connectors (e.g. orders). Your backend signs a short-lived HMAC-SHA256 token using `CUSTOMER_TOKEN_SECRET` (or `POST /api/admin/customer-token`), and passes it as `customerToken` in `window.EMBEDDABLE_CHATBOT_CONFIG`. Unauthenticated or cross-customer requests are strictly refused.

## Example: Connect a PostgreSQL / Supabase Product Table

1. Add `SHOP_DB_URL=postgres://readonly_user:pass@host:5432/db` to your server `.env`.
2. In `/dashboard` → **Connections**, add a **PostgreSQL** or **Supabase** connector with:
   ```json
   {
     "table": "products",
     "allowedTables": ["products"],
     "connectionStringEnv": "SHOP_DB_URL",
     "searchableColumns": ["name", "category", "description"],
     "priceColumn": "price",
     "stockColumn": "stock"
   }
   ```
3. Set **Approved fields**: `sku, name, category, price, currency, stock, description`.
4. Click **Test** to verify read-only connectivity.
5. Paste your single `<script>` tag on your website — done.
