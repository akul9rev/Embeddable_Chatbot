# Widget Config Schema

Configs live in `upload-to-github/backend/configs/<id>.json`. The server strips private fields (`systemPrompt`, `knowledgeBase`) before serving public widget settings to the browser.

## Public Fields (sent to browser widget)

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `id` | `string` | `"default"` | Config slug (`a-z`, `0-9`, `-`, `_`). |
| `title` | `string` | `"Chat Assistant"` | Header title shown in widget. |
| `subtitle` | `string` | `"Typically replies in seconds"` | Status line under title. |
| `businessName` | `string` | `title` | Used in prompts and fallback responses. |
| `welcomeMessage` | `string` | `"Hi! How can I help you today?"` | First bot message shown in empty sessions. |
| `placeholder` | `string` | `"Type your message..."` | Composer textarea placeholder. |
| `position` | `string` | `"bottom-right"` | `bottom-right`, `bottom-left`, `top-right`, `top-left`. |
| `theme` | `string` | `"dark"` | `"dark"` or `"light"`. |
| `primaryColor` | `string` | `"#6366f1"` | Hex or `rgb()` accent color. |
| `secondaryColor` | `string` | `"#8b5cf6"` | Gradient companion accent color. |
| `headerTextColor` | `string` | `"#ffffff"` | Text & icon color on header gradient. |
| `width` | `number` | `390` | Desktop window width (`300–520` px). |
| `height` | `number` | `580` | Desktop window height (`400–760` px). |
| `borderRadius` | `number` | `18` | Corner radius (`8–28` px). |
| `showTypingIndicator` | `boolean` | `true` | Animated dots while waiting for response. |
| `showTimestamps` | `boolean` | `true` | Local timestamp below messages. |
| `showSettingsButton` | `boolean` | `false` | Show live appearance customizer gear icon. |
| `showLeadCapture` | `boolean` | `true` | Show envelope icon / lead capture form. |
| `persistHistory` | `boolean` | `true` | Persist session & messages in `localStorage`. |
| `enableStreaming` | `boolean` | `true` | Stream replies via `POST /api/chat/stream`. |
| `quickReplies` | `string[]` | `[]` | Up to 6 starter prompt chips. |
| `contactEmail` | `string` | `""` | Public support email referenced in answers. |
| `rating` | `string` | `""` | Verified review summary (e.g. `"4.8/5 on Trustpilot"`). |

## Private Fields (server-side only)

| Field | Type | Description |
| :--- | :--- | :--- |
| `systemPrompt` | `string` | Role, tone, and guardrails passed as Gemini `systemInstruction`. |
| `knowledgeBase.description` | `string` | Concise summary of the business. |
| `knowledgeBase.services` | `string[]` | Bullet list of offerings/products. |
| `knowledgeBase.pricing` | `string` | Transparent pricing summary. |
| `knowledgeBase.hours` | `string` | Support / opening hours. |
| `knowledgeBase.faqs` | `{question, answer}[]` | Common Q&As used by both Gemini and local fallback engine. |
| `knowledgeBase.extraNotes` | `string` | Additional verified policies or shipping info. |
