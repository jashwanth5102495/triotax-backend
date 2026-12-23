# triotax-backend

Express + PostgreSQL backend for TrioTax. Media files (company logos, invoice PDFs) are stored in MinIO.

## Media storage (MinIO on Railway)

The `triotax-backend` service stores uploaded files in the MinIO bucket service.
Add these variables to the **triotax-backend** service in Railway (Variables tab):

| Variable | Value |
| --- | --- |
| `MINIO_ENDPOINT` | `bucket.railway.internal` (the internal host of the MinIO **Bucket** service; use the public `https://...up.railway.app` domain instead if you prefer) |
| `MINIO_PORT` | `9000` (for the internal host; use `443` with the public https domain) |
| `MINIO_USE_SSL` | `false` (for the internal host; `true` for the public https domain) |
| `MINIO_ACCESS_KEY` | `${{Bucket.MINIO_ROOT_USER}}` (root user of the MinIO Bucket service) |
| `MINIO_SECRET_KEY` | `${{Bucket.MINIO_ROOT_PASSWORD}}` (root password of the MinIO Bucket service) |
| `MINIO_BUCKET` | `triotax-media` (created automatically on first start) |
| `MINIO_PUBLIC_URL` | optional — leave empty to serve files through the backend |

If the MinIO Bucket service uses different variable names, set the exact root user and password values.
Check the connection with `GET /api/media/health`.

## Media endpoints

- `POST /api/media/upload` — body `{ username, folder, filename, dataUrl }` (base64 data URL). Accepts PNG, JPG, WEBP, GIF, SVG and PDF (max 15 MB). Returns `{ success, key, url, ... }`.
- `GET /api/media/file/:folder/:user/:name` — serve a stored file (add `?download=1` to download).
- `DELETE /api/media/file/:folder/:user/:name` — delete a stored file.
- `GET /api/media/list?username=...` — list stored media records.
- `GET /api/media/health` — check bucket connection.

Object keys: `logos/<username>/<timestamp>-<random>-<name>.<ext>` and `invoices/<username>/<timestamp>-<random>-<name>.pdf`.
The company profile stores the MinIO file URL in `companyProfile.logo`, so the logo stays on all devices.
