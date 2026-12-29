# API reference

The OpenAPI 3.1 spec lives at [`openapi.yaml`](openapi.yaml).

## Browsing with Swagger UI

```bash
docker run --rm -p 8088:8080 \
  -e SWAGGER_JSON=/docs/openapi.yaml \
  -v "$(pwd)/docs:/docs" \
  swaggerapi/swagger-ui
# Open http://localhost:8088
```

> **Authentication note:** All endpoints (except `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/revoke`, `GET /api/health`, `GET /api/metrics`, `GET` and `HEAD /api/logo`, `GET /api/about`, and `GET /api/changelog`) require the session cookie set by `POST /api/auth/login`. Over HTTPS the cookie is `__Host-ludus_session`. Over plain HTTP (`npm run dev`) it is `ludus_session`. A session lasts 8 hours; `SESSION_MAX_AGE_HOURS` can shorten that.

A request that changes state must come from the LUX origin. Other origins get 403. Routes marked **Admin required** return 403 to everyone else, and check the admin role with Ludus rather than trusting the cookie.

## Checking the spec

Every `route.ts` under `src/app/api/` has an entry in the spec. Update it in the same change as the route, then lint it:

```bash
docker run --rm -v "$(pwd)/docs:/spec:ro" redocly/cli:latest lint /spec/openapi.yaml
```
