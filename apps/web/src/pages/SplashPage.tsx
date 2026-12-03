import { motion } from "framer-motion";
import { type ChangeEvent, type DragEvent, useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { uploadResume } from "@/lib/api";
import { Link } from "@/lib/router";

type UploadState = "idle" | "uploading" | "success" | "error" | "too-large";

const cardVariants = {
  hidden: { opacity: 0, y: 16 },
  visible: { opacity: 1, y: 0 },
};

// Keep in sync with the bodyLimit on POST /onboarding/resume
// (apps/api/src/app.ts) -- checking client-side first gives a specific,
// honest message instead of a generic "Something went wrong" after a 413
// round-trip, but the server limit is the real enforcement.
const MAX_RESUME_SIZE_BYTES = 10 * 1024 * 1024;

/**
 * The logged-out splash/onboarding screen -- the first thing any visitor
 * sees. Two steps, matching the product vision: upload a resume, then
 * connect an email account (email connection is how application status --
 * rejections, interview requests, offers -- gets tracked later on).
 */
export default function SplashPage() {
  const [uploadState, setUploadState] = useState<UploadState>("idle");
  const [fileName, setFileName] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);

  // Shared by both the click-to-browse path (handleFileChange, via the
  // hidden <input>) and the drag-and-drop path (handleDrop) so the
  // validation/upload behavior -- and the UI states it produces -- can't
  // drift between the two.
  async function handleFile(file: File) {
    setFileName(file.name);

    if (file.size > MAX_RESUME_SIZE_BYTES) {
      setUploadState("too-large");
      return;
    }

    setUploadState("uploading");

    try {
      const result = await uploadResume(file);
      setUploadState(result.ok ? "success" : "error");
    } catch {
      setUploadState("error");
    }
  }

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const input = event.target;
    const file = input.files?.[0];
    if (!file) return;

    // Browsers only fire "change" when the input's value actually changes,
    // so re-selecting the exact same file (e.g. retrying after an error)
    // would otherwise silently do nothing. Clearing it here means the next
    // pick -- even of the same file -- fires change again.
    input.value = "";

    await handleFile(file);
  }

  function handleDragOver(event: DragEvent<HTMLLabelElement>) {
    // Required to allow a drop to register at all, and to stop the
    // browser's default "navigate to the dropped file" behavior.
    event.preventDefault();
    setIsDragOver(true);
  }

  function handleDragLeave(event: DragEvent<HTMLLabelElement>) {
    event.preventDefault();

    // dragleave bubbles from the label's own child <span>s, so moving the
    // cursor from the label's padding onto its inner text fires this even
    // though the pointer never actually left the drop zone. Only clear the
    // highlight when the cursor's new target is truly outside the zone --
    // otherwise the highlight flickers on every pixel of internal movement.
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;

    setIsDragOver(false);
  }

  async function handleDrop(event: DragEvent<HTMLLabelElement>) {
    event.preventDefault();
    setIsDragOver(false);

    // If multiple files are dropped at once, take only the first and
    // ignore the rest -- this mirrors the click-to-browse <input> (which
    // isn't `multiple`) rather than silently uploading several or
    // requiring extra multi-file UI the product doesn't need yet.
    const file = event.dataTransfer.files?.[0];
    if (!file) return;

    await handleFile(file);
  }

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-10 bg-background px-4 py-16 text-foreground">
      <motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.5 }}
        className="max-w-xl text-center"
      >
        <h1 className="text-4xl font-bold tracking-tight sm:text-5xl">
          Hi — I'm here to help you find a job.
        </h1>
        <p className="mt-4 text-lg text-muted-foreground">
          Tell me a bit about what you're looking for and I'll help you keep track of every
          application, from first click to final offer. Just two quick things to get started.
        </p>
      </motion.div>

      <motion.div
        initial="hidden"
        animate="visible"
        variants={{
          hidden: {},
          visible: { transition: { staggerChildren: 0.15, delayChildren: 0.35 } },
        }}
        className="grid w-full max-w-3xl gap-6 sm:grid-cols-2"
      >
        <motion.div variants={cardVariants} transition={{ duration: 0.4 }}>
          <Card className="flex h-full flex-col">
            <CardHeader>
              <span className="text-sm font-semibold text-primary">Step 1</span>
              <CardTitle>Upload your resume</CardTitle>
              <CardDescription>
                Drop in your resume so I know your background and can start matching you with roles
                worth your time.
              </CardDescription>
            </CardHeader>
            <CardContent className="mt-auto">
              <label
                htmlFor="resume-upload"
                data-testid="resume-upload-dropzone"
                data-drag-over={isDragOver}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                className={`flex cursor-pointer flex-col items-center justify-center gap-2 rounded-md border-2 border-dashed px-4 py-8 text-center transition-colors hover:border-primary hover:bg-muted ${
                  isDragOver ? "border-primary bg-muted" : "border-border"
                }`}
              >
                <span className="text-sm font-medium">
                  {fileName ?? "Click to choose a file, or drag one here"}
                </span>
                <span className="text-xs text-muted-foreground">PDF, DOC, or DOCX, up to 10MB</span>
              </label>
              <input
                id="resume-upload"
                data-testid="resume-upload-input"
                type="file"
                accept=".pdf,.doc,.docx"
                className="sr-only"
                onChange={handleFileChange}
              />
              <p
                data-testid="resume-upload-status"
                className="mt-3 min-h-5 text-sm"
                aria-live="polite"
              >
                {uploadState === "uploading" && "Uploading..."}
                {uploadState === "success" && `Got it — ${fileName} is in.`}
                {uploadState === "error" && "Something went wrong. Mind trying again?"}
                {uploadState === "too-large" &&
                  `${fileName} is over 10MB — try a smaller file, or a plain-text export of it.`}
              </p>
            </CardContent>
          </Card>
        </motion.div>

        <motion.div variants={cardVariants} transition={{ duration: 0.4 }}>
          <Card className="flex h-full flex-col">
            <CardHeader>
              <span className="text-sm font-semibold text-primary">Step 2</span>
              <CardTitle>Connect your email</CardTitle>
              <CardDescription>
                This is how I follow your applications after you hit submit — rejections, interview
                requests, and offers all show up here automatically, no manual logging.
              </CardDescription>
            </CardHeader>
            <CardContent className="mt-auto">
              <motion.div
                whileHover={{ scale: 1.03 }}
                whileTap={{ scale: 0.97 }}
                className="inline-block"
              >
                <Button asChild size="lg" data-testid="connect-email-cta">
                  <Link to="/connect-email">Connect your email</Link>
                </Button>
              </motion.div>
            </CardContent>
          </Card>
        </motion.div>
      </motion.div>
    </main>
  );
}
