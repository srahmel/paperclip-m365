import { createContext, useCallback, useContext, useRef } from "react";
export const Fixture = createContext(null);
export function usePluginAction(name) {
  const fixture = useContext(Fixture);
  const current = useRef(fixture);
  current.current = fixture;
  return useCallback(parameters => current.current.action(name, parameters), [name]);
}
