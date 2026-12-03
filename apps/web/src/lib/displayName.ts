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
 *
 * A "+tag" suffix (RFC 5233 sub-addressing, e.g. "nicole+jobs@gmail.com")
 * is dropped before any of the above runs. This gets a deliberate rule of
 * its own, not just "fall through to the generic fallback," because this
 * is specifically a job-search app: using a "+jobs"-style tag to route
 * application email into its own folder is a common, expected pattern for
 * exactly the users signing in here, and the tag is metadata about mail
 * routing, not part of anyone's name. Leaving it in would read as
 * "Nicole+jobs" -- name-shaped but visibly wrong -- for precisely the
 * users most likely to trigger it.
 */
export function deriveDisplayName(email: string): string {
  const atIndex = email.indexOf("@");
  const localPart = atIndex === -1 ? email : email.slice(0, atIndex);
  const [withoutTag] = localPart.split("+");

  const parts = withoutTag.split(/[._-]+/).filter((part) => part.length > 0);

  if (parts.length === 0) {
    return "";
  }

  return parts.map(capitalize).join(" ");
}
