# `curb logout`

Revokes this machine's session and deletes the stored credentials and project keys, and any
sign-in with a code (`curb login --device`) still waiting for approval, so no later command
finishes it and signs this machine in again.

```bash
npx curb logout
```

## Version history

| Version | Changes |
|---|---|
| v1.40.0 | Also removes a sign-in with a code still waiting for approval |
| v1.3.4 | `curb logout` introduced |
