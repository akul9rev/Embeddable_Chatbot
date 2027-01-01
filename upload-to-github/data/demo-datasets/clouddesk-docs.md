# CloudDesk Documentation

## Webhooks Setup
CloudDesk sends signed HTTP POST webhooks whenever a conversation opens, receives a reply, or gets tagged. Enable webhooks under Workspace Settings → Integrations and verify signatures using the `X-CloudDesk-Signature` header.

## Rate Limits
Starter workspaces allow 60 API requests per minute. Growth workspaces allow 300 API requests per minute. When a limit is exceeded, CloudDesk responds with HTTP 429 and a `Retry-After` header.

## Team Inbox Routing
Incoming support emails can be auto-assigned to team members based on keywords, business hours, or round-robin rotation. Unassigned threads appear in the Shared Queue view.

## Data Export
Workspace admins can export conversations and customer enquiries in CSV or JSON format at any time from Workspace Settings → Privacy & Export.
