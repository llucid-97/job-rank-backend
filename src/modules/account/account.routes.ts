import { getSearchHistory, saveSearchHistory } from "../jobs/search.controller.js";
import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { requireActiveAccount } from "../../middleware/require-active-account.js";
import {
  getMe,
  getPreferences,
  deleteMe,
  updateMe,
  updatePreferences,
} from "./account.controller.js";

export const accountRouter = Router();

accountRouter.use(authenticate);

// Account deletion must remain available to authenticated suspended users.
accountRouter.delete("/me", deleteMe);

accountRouter.use(requireActiveAccount);
accountRouter.get("/me", getMe);
accountRouter.patch("/me", updateMe);

accountRouter.get("/preferences", getPreferences);
accountRouter.patch("/preferences", updatePreferences);

accountRouter.get("/search-history", getSearchHistory);
accountRouter.put("/search-history", saveSearchHistory);
