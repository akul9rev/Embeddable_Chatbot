# Configuration Reference

Business configurations are managed visually at `/dashboard` (stored in PostgreSQL when `DATABASE_URL` is configured, or `upload-to-github/data/store/configs.json` locally). Built-in fictional demo presets live under `upload-to-github/backend/configs/`.

## Public Fields (returned by `/api/widget/config/:id`)

`id`, `isDemo`, `status` (`draft` | `published`), `version`, `title`, `subtitle`, `businessName`, `welcomeMessage`, `placeholder`, `position`, `offsetX`, `offsetY`, `width`, `height`, `borderRadius`, `primaryColor`, `secondaryColor`, `headerTextColor`, `backgroundColor`, `theme` (`light` | `dark` | `system`), `avatarUrl`, `logoUrl`, `launcherIcon`, `personality`, `defaultLanguage`, `supportedLanguages`, `showTypingIndicator`, `showTimestamps`, `showSettingsButton`, `showLeadCapture`, `showFeedback`, `showExpandButton`, `showSources`, `persistHistory`, `enableStreaming`, `proactiveGreetingDelay`, `maxMessages`, `autoExpand`, `quickReplies`, `contactMethods`, `privacyNotice`, `leadFields`.

## Server-Only Fields (never sent to browser widget)

- `systemPrompt`
- `allowedOrigins`
- `knowledgeBase` (`description`, `services`, `products`, `pricing`, `currency`, `hours`, `timezone`, `location`, `shippingPolicy`, `returnPolicy`, `refundPolicy`, `bookingInfo`, `discountPolicy`, `links`, `faqs`, `extraNotes`, `sources`)

Placeholder emails (`example.com`, `.example`, `.test`) are automatically stripped from non-demo public widget responses and blocked from publishing.
