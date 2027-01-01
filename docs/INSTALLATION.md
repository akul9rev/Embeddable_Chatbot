# Installation Guide

## Preferred: Single `<script>` Tag

Place before `</body>`:

```html
<script
  src="https://YOUR-SERVER/embed.js"
  data-config="YOUR-CHATBOT-ID"
  async
></script>
```

Optional `data-*` overrides: `data-title`, `data-subtitle`, `data-welcome`, `data-placeholder`, `data-color`, `data-secondary`, `data-theme` (`light`, `dark`, `system`), `data-position` (`bottom-right`, `bottom-left`, `top-right`, `top-left`), `data-open="true"`, `data-leads="false"`.

## URL Query Form (No-Code Builders)

```html
<script src="https://YOUR-SERVER/embed.js?config=noir-vogue&theme=light&color=18181b" async></script>
```

## Platform Notes

- **Plain HTML / JS:** Paste before `</body>`.
- **React / Vite:** Paste inside `index.html` before `</body>`.
- **Next.js (App Router):** Use `<Script src="https://YOUR-SERVER/embed.js" data-config="ID" strategy="afterInteractive" />` in `app/layout.tsx`.
- **Vue:** Paste inside `index.html` before `</body>` (SPA navigation keeps the Shadow DOM host alive).
- **Shopify:** Online Store → Themes → Edit code → `theme.liquid`, paste before `</body>`.
- **WordPress / Elementor:** Use a header/footer snippet plugin or theme footer hook (not tested against every plugin combination).
- **Webflow / Squarespace / Wix:** Paste into Site Settings → Custom Code → Footer.
- **Google Tag Manager:** Custom HTML tag triggered on **All Pages**.
- **`<iframe>` (when scripts are blocked):**
  ```html
  <iframe
    src="https://YOUR-SERVER/embed-frame?config=noir-vogue&theme=light"
    style="width:380px;height:560px;border:1px solid #e7e5e4;border-radius:18px;"
    allow="clipboard-write"
  ></iframe>
  ```

## JavaScript API & Events

Available via `window.chatbot`:
- `open()`, `close()`, `toggle()`, `destroy()`
- `updateConfig(partial)`
- `resetConversation()`
- `sendMessage(text)`
- `openLeadForm()`, `closeLeadForm()`, `isWidgetOpen()`

Custom events on `window` (no sensitive message contents exposed):
`ec:ready`, `ec:open`, `ec:close`, `ec:message`, `ec:lead`, `ec:error`.
