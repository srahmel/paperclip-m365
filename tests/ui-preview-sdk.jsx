import { createContext, useCallback, useContext, useRef, useSyncExternalStore } from "react";
export const Fixture = createContext(null);
export function usePluginData() {
  return { data: { version: "fixture", status: "ready", microsoftIntegration: "governed-operations" }, loading: false, error: null };
}
export function usePluginAction(name) {
  const fixture = useContext(Fixture);
  const current = useRef(fixture);
  current.current = fixture;
  return useCallback(parameters => current.current.action(name, parameters), [name]);
}
// Like the host, resolve links without a company prefix in slots whose context lacks one.
export const CompanyPrefix = createContext("/TST");
export function useHostNavigation() {
  const prefix = useContext(CompanyPrefix);
  const resolveHref = to => to.startsWith("/TST/") ? to : prefix + to;
  function navigate(to) {
    history.pushState(null, "", resolveHref(to));
    dispatchEvent(new Event("popstate"));
  }
  return { resolveHref, navigate, linkProps: to => ({ href: resolveHref(to), onClick(event) { event.preventDefault(); navigate(to); } }) };
}
function subscribe(listener) {
  addEventListener("popstate", listener);
  return () => removeEventListener("popstate", listener);
}
export function useHostLocation() {
  return { pathname: useSyncExternalStore(subscribe, () => location.pathname), search: "", hash: "" };
}
