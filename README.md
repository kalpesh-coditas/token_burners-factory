# token_burners

Based on [Symphony](https://github.com/openai/symphony) by OpenAI, Apache 2.0; see [NOTICE](NOTICE).

token_burners turns project work into isolated, autonomous implementation runs, allowing teams to manage
work instead of supervising coding agents.

[![token_burners demo video preview](.github/media/token_burners-demo-poster.jpg)](https://player.vimeo.com/video/1186371009?h=5626e4b899)

_In this [demo video](https://player.vimeo.com/video/1186371009?h=5626e4b899), token_burners monitors a Linear board for work and spawns agents to handle the tasks. The agents complete the tasks and provide proof of work: CI status, PR review feedback, complexity analysis, and walkthrough videos. When accepted, the agents land the PR safely. Engineers do not need to supervise Codex; they can manage the work at a higher level._

> [!WARNING]
> token_burners is a low-key engineering preview for testing in trusted environments.

## Factory

To run token_burners as a software factory on your own private repo, see the
[factory guide](factory/README.md).

## Running token_burners

### Requirements

token_burners works best in codebases that have adopted
[harness engineering](https://openai.com/index/harness-engineering/). token_burners is the next step --
moving from managing coding agents to managing work that needs to get done.

### Option 1. Make your own

Tell your favorite coding agent to build token_burners in a programming language of your choice:

> Implement token_burners according to the following spec:
> https://github.com/openai/symphony/blob/main/SPEC.md

### Option 2. Use our experimental reference implementation

Check out [elixir/README.md](elixir/README.md) for instructions on how to set up your environment
and run the Elixir-based token_burners implementation. You can also ask your favorite coding agent to
help with the setup:

> Set up token_burners for my repository based on
> https://github.com/openai/symphony/blob/main/elixir/README.md

---

## License

This project is licensed under the [Apache License 2.0](LICENSE).
