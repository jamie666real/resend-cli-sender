import assert from "node:assert/strict";
import test from "node:test";
import { parseEgg, renderStartup } from "./eggs.js";

test("imports a Pterodactyl-style egg and renders startup variables", () => {
  const egg = parseEgg({
    name: "Example server",
    startup: "java -Xmx{{SERVER_MEMORY}}M -jar {{SERVER_JARFILE}}",
    docker_images: { java: "example/java:latest" },
    variables: [
      {
        name: "Server jar",
        env_variable: "SERVER_JARFILE",
        default_value: "server.jar",
        required: true,
      },
    ],
  });

  const rendered = renderStartup(egg, {}, 2048, 25565);
  assert.equal(rendered.command, "java -Xmx2048M -jar server.jar");
  assert.deepEqual(rendered.environment, {
    SERVER_MEMORY: "2048",
    SERVER_PORT: "25565",
    SERVER_JARFILE: "server.jar",
  });
});

test("rejects eggs that could not launch a server", () => {
  assert.throws(
    () => parseEgg({ name: "Broken", startup: "run" }),
    /must define an image/,
  );
});

test("rejects Docker image values that could be interpreted as CLI options", () => {
  assert.throws(
    () => parseEgg({ name: "Unsafe", startup: "run", image: "--help" }),
    /without whitespace or leading options/,
  );
});

test("requires values for required egg variables", () => {
  const egg = parseEgg({
    name: "Required variable",
    startup: "run {{TOKEN}}",
    image: "example/server:latest",
    variables: [
      {
        env_variable: "TOKEN",
        default_value: "",
        required: true,
      },
    ],
  });

  assert.throws(() => renderStartup(egg, {}, 1024, 30000), /TOKEN is missing/);
});
