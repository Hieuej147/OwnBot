import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { browserOrigin } from "./app/routes";
import App from "./App";
import AuthGate from "./app/auth-gate";
import { createQueryClient } from "./api/query-client";
import "./styles/index.css";
import { configureApiClient } from "./api/client";

configureApiClient({ origin: browserOrigin() });

const queryClient = createQueryClient();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <AuthGate>
        <App />
      </AuthGate>
    </QueryClientProvider>
  </StrictMode>,
);
