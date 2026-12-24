.PHONY: help install up down logs migrate seed dev worker build start start-worker start-cluster typecheck lint format test test-int sim sim-300 sim-stream docker-up docker-down docker-build

help:
	@echo "Tomato Live — Available Make Targets:"
	@echo "  make install       Install npm dependencies"
	@echo "  make up            Start PostgreSQL and Redis via Docker Compose"
	@echo "  make down          Stop Docker Compose services"
	@echo "  make logs          Tail Docker Compose logs"
	@echo "  make migrate       Run PostgreSQL database migrations"
	@echo "  make seed          Seed demo login accounts (customer/restaurant/rider/admin)"
	@echo "  make dev           Start API/SSE server in watch mode"
	@echo "  make worker        Start BullMQ dispatch worker in watch mode"
	@echo "  make build         Compile TypeScript to dist/"
	@echo "  make start         Run compiled API server (dist/server.js)"
	@echo "  make start-worker  Run compiled worker (dist/worker.js)"
	@echo "  make start-cluster Run multi-core API + worker cluster (dist/cluster.js)"
	@echo "  make typecheck     Run TypeScript typecheck"
	@echo "  make lint          Run ESLint"
	@echo "  make format        Format files with Prettier"
	@echo "  make test          Run unit tests"
	@echo "  make test-int      Run integration race tests (requires DB + Redis)"
	@echo "  make sim           Run 200-order / 100-rider load simulator"
	@echo "  make sim-300       Run 300-order / 100-rider benchmark"
	@echo "  make docker-up     Build and start full stack (postgres, redis, api, worker)"
	@echo "  make docker-down   Stop full stack containers"
	@echo "  make docker-build  Build production Docker image"

install:
	npm install

up:
	docker compose up -d --wait postgres redis

down:
	docker compose down

logs:
	docker compose logs -f

migrate:
	npm run migrate

seed:
	npm run seed

dev:
	npm run dev

worker:
	npm run dev:worker

build:
	npm run build

start:
	npm run start

start-worker:
	npm run start:worker

start-cluster:
	npm run start:cluster

typecheck:
	npm run typecheck

lint:
	npm run lint

format:
	npm run format

test:
	npm test

test-int:
	npm run test:integration

sim:
	npm run sim

sim-300:
	SIM_ORDERS=300 SIM_RIDERS=100 npm run sim

sim-stream:
	SIM_ORDERS=300 SIM_RIDERS=100 SIM_USE_STREAM=true npm run sim

docker-up:
	docker compose --profile full up -d --build

docker-down:
	docker compose --profile full down

docker-build:
	docker build -t tomato-live .
