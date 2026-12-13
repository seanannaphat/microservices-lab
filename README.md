# Microservices LAB - Starter Kit

Starting point for students. The database script, Docker Compose file, Dockerfiles and the
end-to-end test are ready. Write everything marked `// TODO`, following Levels 1 to 5 in the lab guide.

```bash
mysql -uroot -p < db/init/01-init.sql      # or: docker compose up -d mysql
cd product-service && npm install && npm run dev
```

Check your work: `node tests/e2e.mjs` (26 passed = all levels complete).
