import React from "react";
import { SessionRenderActivityContext } from "../../contexts/SessionRenderActivityContext";

const active = { isActive: true };
const inactive = { isActive: false };

export const SessionRenderActivityProvider: React.FC<{
  isActive: boolean;
  children: React.ReactNode;
}> = ({ isActive, children }) => (
  <SessionRenderActivityContext.Provider value={isActive ? active : inactive}>
    {children}
  </SessionRenderActivityContext.Provider>
);
