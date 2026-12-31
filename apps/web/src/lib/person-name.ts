/** One rule for a person's name wherever it is typed (sign-up, profile, contact): letters in any language, spaces, and . ' - only. */
import { z } from "zod";

export const PERSON_NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M} .'’-]*$/u;

export const personNameSchema = (label: string, max = 50, min = 1) =>
  z
    .string({ required_error: `${label} is required`, invalid_type_error: `${label} must be text` })
    .max(max * 2, `${label} must be ${max} characters or fewer`)
    // hidden/control characters (CR/LF, tabs) become spaces so they can never forge a log line or an email header; then tidy the spaces
    .transform((v) => v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim())
    .pipe(
      z
        .string()
        .min(1, `${label} is required`)
        .min(min, `${label} is too short`)
        .max(max, `${label} must be ${max} characters or fewer`)
        .regex(PERSON_NAME_RE, `${label} can only have letters, spaces and . ' -`),
    );
