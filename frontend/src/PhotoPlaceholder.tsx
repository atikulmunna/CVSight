// Stands in for a workspace that needs a photo, so no other photo's boxes ever show.
export function PhotoPlaceholder({
  failed,
  onRetry,
}: {
  failed: boolean;
  onRetry: () => void;
}) {
  if (!failed) {
    return (
      <section className="review-empty" role="status">
        Loading photo
      </section>
    );
  }
  return (
    <section className="review-empty" role="alert">
      <h1>This photo could not be loaded</h1>
      <p>Check that the server is running and that the photo still exists.</p>
      <div>
        <button type="button" onClick={onRetry}>
          Try again
        </button>
      </div>
    </section>
  );
}
