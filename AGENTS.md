# Security architecture
- Use `public.user_roles` as the authorization source and resolve notification recipients from database records so clients cannot choose privileged roles or recipients.