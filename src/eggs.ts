import { randomUUID } from "node:crypto";

export type EggVariable = {
  name: string;
  defaultValue: string;
  required: boolean;
};

export type Egg = {
  id: string;
  name: string;
  description: string;
  images: string[];
  startup: string;
  variables: EggVariable[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

export function parseEgg(input: unknown): Egg {
  if (!isRecord(input)) {
    throw new Error("Egg JSON must contain an object");
  }

  const name = requiredString(input.name, "name");
  const startup = requiredString(input.startup, "startup");
  const images: string[] = [];

  if (typeof input.image === "string" && input.image.trim()) {
    images.push(validateImage(input.image));
  }
  if (isRecord(input.docker_images)) {
    for (const image of Object.values(input.docker_images)) {
      if (typeof image === "string" && image.trim()) {
        images.push(validateImage(image));
      }
    }
  }
  const uniqueImages = [...new Set(images)];
  if (uniqueImages.length === 0) {
    throw new Error("Egg must define an image or at least one docker_images entry");
  }

  const variables: EggVariable[] = [];
  if (Array.isArray(input.variables)) {
    for (const rawVariable of input.variables) {
      if (!isRecord(rawVariable)) {
        throw new Error("Each egg variable must be an object");
      }
      const name = requiredString(rawVariable.env_variable, "variable env_variable");
      if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) {
        throw new Error(`Invalid environment variable name: ${name}`);
      }
      variables.push({
        name,
        defaultValue:
          typeof rawVariable.default_value === "string"
            ? rawVariable.default_value
            : "",
        required: rawVariable.required === true,
      });
    }
  }

  return {
    id: randomUUID(),
    name,
    description:
      typeof input.description === "string" ? input.description : "",
    images: uniqueImages,
    startup,
    variables,
  };
}

function validateImage(image: string): string {
  const value = image.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,254}$/.test(value)) {
    throw new Error("Docker image references must be valid names without whitespace or leading options.");
  }
  return value;
}

export function renderStartup(
  egg: Egg,
  values: Record<string, string>,
  memoryMiB: number,
  port: number,
): { command: string; environment: Record<string, string> } {
  const environment: Record<string, string> = {
    SERVER_MEMORY: String(memoryMiB),
    SERVER_PORT: String(port),
  };

  for (const variable of egg.variables) {
    const value = values[variable.name] ?? variable.defaultValue;
    if (variable.required && value.trim() === "") {
      throw new Error(`Required egg variable ${variable.name} is missing`);
    }
    environment[variable.name] = value;
  }

  let command = egg.startup.replace(
    /\{\{([A-Z_][A-Z0-9_]*)\}\}/g,
    (placeholder, key: string) => environment[key] ?? placeholder,
  );
  command = command.replace(/\{\{SERVER_MEMORY\}\}/g, String(memoryMiB));
  command = command.replace(/\{\{SERVER_PORT\}\}/g, String(port));
  return { command, environment };
}
