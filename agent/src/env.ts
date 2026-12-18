// Загружает agent/.env (если есть) до импорта инструментов.
import { existsSync } from "node:fs";
if (existsSync(".env")) process.loadEnvFile(".env");
