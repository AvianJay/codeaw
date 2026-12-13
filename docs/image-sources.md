# Companion image references

In a paired Companion chat, ask for a new image or an edit and attach a
picture. To let the model choose a file instead, grant read access to one
file, a folder, or the current workspace. For example, send this as its own
message:

```text
/image-sources allow workspace:assets/mascot.png
```

Then ask: “Use workspace:assets/mascot.png as the reference and draw a
winter outfit.” The image tool can select that file. Before reading a
workspace file or fetching a web image, the bridge asks you to confirm the
specific references and image provider for **one** image request. Check the
paths and host carefully: generation can cost money, and original files may
contain metadata such as GPS coordinates. Remove private metadata first.
General chat Full mode does not grant image access or approve transfers.

## Grant and revoke access

Send commands directly from a paired device, not through a scheduled task,
a queued prompt, quoted text or a model tool. Use forward slashes and paths
relative to this chat's working directory, without quotes.

| Command | Effect |
| --- | --- |
| `/image-sources` or `/image-sources list` | Show current grants, remaining time, web setting and help. |
| `/image-sources allow workspace:assets/art.png` | Grant read access to a supported image file. |
| `/image-sources allow workspace:assets` | Grant access to images in this directory and its descendants. |
| `/image-sources allow workspace:.` | Grant access to eligible images throughout this workspace, **not** the host or other projects. |
| `/image-sources remove workspace:assets` | Remove that exact grant. A broader grant may still cover the same files. |
| `/image-sources clear` | Remove all local grants in this chat. Does not change the web setting. |
| `/image-sources remove web` | Disable public web references for this chat. |
| `/image-sources allow web` | Restore one-request review of public web references. |

Local grants last 30 minutes, with up to 16 per chat. They are bound to
the chat, its working directory and the image service configuration, not
persisted to disk. Changing these can invalidate grants. Restarting the bridge
resets local grants to none and web access to one-request review. Revocation
cannot recall images already sent. In a projectless chat the working
directory is private to that chat. Open a chat in the right project or attach
the file instead of trying to navigate up from that directory.

## Accepted sources and limits

- The tool accepts `workspace:relative/path.png` and direct public HTTPS
  image links, for example `https://images.example.org/photo.jpg`. A model
  may propose a URL it discovered, but the bridge does not import arbitrary
  downloads, extract images from HTML, sign in to websites or use browser
  cookies. The origin sees a request from the bridge's network. Do not use
  signed links or private paths.
- Web references need a public DNS name and a direct 200 response with a
  matching PNG, JPEG or WebP content type. No IP literals, URL credentials,
  queries, fragments, custom ports, redirects, retries or compression.
  The bridge verifies all DNS answers, connects to one of the approved
  addresses with TLS checked against the original host, and applies a
  15-second deadline per image. It does not send provider credentials to
  the image host.
- Only static PNG, JPEG and WebP images, up to 8 MiB each, at most 8,192
  pixels per side and 24 million pixels in total. The bridge checks the
  container, MIME type and dimensions, not a full pixel decode. A provider
  can still reject an image. A request can use up to four images and 16 MiB
  of reference data combined.
- No absolute paths, parent traversal, hidden paths, common credential
  filenames, symbolic links, junctions, hard links or special files. These
  checks constrain the image tool, not unrelated shell or file tools. They
  do not identify all sensitive content. Prefer granting a single file or
  a dedicated image folder over a broad grant.
