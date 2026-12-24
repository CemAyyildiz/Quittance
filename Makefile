.PHONY: dev dev-down dev-seed dev-smoke check

dev:
	docker compose up -d --wait

dev-down:
	docker compose down $(if $(filter 1,$(VOLUMES)),--volumes,)

dev-seed:
	docker compose exec backend node /app/scripts/dev/seed.mjs --print-keys

dev-smoke:
	docker compose exec -T backend node /app/scripts/dev/seed.mjs --smoke

check:
	bash scripts/dev/check.sh
