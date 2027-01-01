# Trust assumptions

Treat the model, document text, remote responses and browser content as fallible inputs. Protect wallet keys, recipient identity, spending constraints and the user's decision.

Review which component can choose the destination, which component can change the transaction and which component can submit it. Require independent validation before a request crosses each boundary. If local key storage or the wallet itself is compromised, stop using the environment and follow incident procedures.
