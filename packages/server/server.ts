import { createApp } from "./src/http/app";
import { getServices } from "./src/http/services";

export default createApp(getServices);
