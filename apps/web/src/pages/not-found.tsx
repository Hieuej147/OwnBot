import { Link } from "react-router-dom";
import { paths } from "../app/routes";

/** Any URL the app does not know. */
export default function NotFoundPage() {
  return <main className="grid min-h-dvh place-content-center gap-4 p-6"><h1 className="text-lg font-semibold">Page not found</h1><Link className="underline" to={paths.root}>Back to chats</Link></main>;
}
