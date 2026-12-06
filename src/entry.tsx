import { render } from "preact";
import { App } from "./App";
import "./home.css";

const root = document.getElementById("app");
if (root) {
  render(<App />, root);
}
