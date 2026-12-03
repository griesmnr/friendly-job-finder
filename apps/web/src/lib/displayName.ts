function capitalize(word: string): string {
  if (word.length === 0) {
    return word;
  }
  return word[0].toUpperCase() + word.slice(1);
}

/**
 * Derives a display name from an email address's local part (everything
 * before "@"), since that's the only identity-shaped data this app has --
 * there's no separate "display name" column anywhere (see the dashboard
 * ticket's scope).
 *
 * "first.last", "first_last" and "first-last" locals are split on their
 * separator and each piece is capitalized ("nicole.griesmeyer" ->
 * "Nicole Griesmeyer"). Anything else -- no separator at all, including a
 * trailing number -- just gets its first letter capitalized as a whole
 * ("nicole123" -> "Nicole123"). That fallback is deliberately simple:
 * guessing where a name ends and a number or random suffix begins would
 * need something closer to a real name-parsing library to do well, and
 * getting it wrong (e.g. "Nicole 123") would look worse than leaving it
 * alone.
 */
export function deriveDisplayName(email: string): string {
  const atIndex = email.indexOf("@");
  const localPart = atIndex === -1 ? email : email.slice(0, atIndex);

  const parts = localPart.split(/[._-]+/).filter((part) => part.length > 0);

  if (parts.length === 0) {
    return "";
  }

  return parts.map(capitalize).join(" ");
}
