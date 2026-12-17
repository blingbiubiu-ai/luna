import Avatar from "boring-avatars";

/** A person's avatar: their picture, or a generated one from their name. */
export function PersonAvatar({ name, url, size = 36 }: { readonly name: string; readonly url: string | null | undefined; readonly size?: number }) {
  return url
    ? <img alt={name} src={url} width={size} height={size} className="aspect-square shrink-0 rounded-full object-cover" style={{ width: size, height: size }} />
    : <span className="shrink-0"><Avatar name={name} variant="beam" size={size} /></span>;
}
